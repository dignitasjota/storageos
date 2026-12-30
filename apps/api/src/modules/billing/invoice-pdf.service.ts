import { randomUUID } from 'node:crypto';

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ConflictException, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NON_CASH_PAYMENT_METHODS, type InvoiceDto } from '@storageos/shared';

import { BILL_TO_SELECT, billToParty } from '../../common/bill-to';
import { loadPendingFirstPayment } from '../../common/first-payment';
import { todayInTimezone } from '../../common/format';
import { invoiceDownloadKey, invoiceDownloadUrl } from '../../common/invoice-download-token';
import { loadInvoicePaymentHint, type InvoicePaymentHint } from '../../common/invoice-payment-hint';
import { IdlePdfBrowser } from '../../common/puppeteer';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';
import { HoldedSyncService } from '../accounting/holded-sync.service';
import { PrismaService } from '../database/prisma.service';
import { FilesService } from '../files/files.service';

import { renderInvoiceHtml } from './invoice-pdf-template';
import { InvoicesService } from './invoices.service';

import type { Env } from '../../config/env.schema';

/** Ya hay un PDF guardado y la factura no lo tiene vinculado (409). */
export const INVOICE_PDF_UNLINKED = 'invoice_pdf_unlinked';

/** Clave del PDF de una factura en el almacén (siempre la misma). */
export function invoicePdfKey(tenantId: string, invoiceId: string, invoiceNumber: string): string {
  return `${tenantId}/invoices/${invoiceId}-${invoiceNumber.replace(/[/\\]/g, '_')}.pdf`;
}

@Injectable()
export class InvoicePdfService implements OnModuleDestroy {
  private readonly logger = new Logger(InvoicePdfService.name);
  private readonly pdfBrowser = new IdlePdfBrowser();
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly apiBaseUrl: string;
  private readonly downloadKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
    private readonly files: FilesService,
    private readonly holded: HoldedSyncService,
    config: ConfigService<Env, true>,
  ) {
    this.s3 = new S3Client({
      region: 'us-east-1',
      endpoint: `${config.get('MINIO_USE_SSL', { infer: true }) ? 'https' : 'http'}://${config.get('MINIO_ENDPOINT', { infer: true })}:${config.get('MINIO_PORT', { infer: true })}`,
      credentials: {
        accessKeyId: config.get('MINIO_ACCESS_KEY', { infer: true }),
        secretAccessKey: config.get('MINIO_SECRET_KEY', { infer: true }),
      },
      forcePathStyle: true,
    });
    this.bucket = config.get('MINIO_BUCKET_INVOICES', { infer: true });
    this.apiBaseUrl = config.get('API_BASE_URL', { infer: true });
    this.downloadKey = invoiceDownloadKey(config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
  }

  async onModuleDestroy(): Promise<void> {
    await this.pdfBrowser.close();
  }

  /** El PDF guardado o, si aún no lo tiene, lo genera ahora. */
  async ensure(tenantId: string, invoiceId: string): Promise<void> {
    const row = await this.prisma.withTenant(
      (tx) =>
        tx.invoice.findFirst({ where: { id: invoiceId }, select: { pdfUrl: true, status: true } }),
      tenantId,
    );
    if (!row || row.pdfUrl || row.status === 'draft') return;
    await this.generate(tenantId, invoiceId);
  }

  async generate(tenantId: string, invoiceId: string): Promise<{ pdfUrl: string }> {
    const invoice = await this.invoices.detail(tenantId, invoiceId);
    if (invoice.status === 'draft') {
      throw new Error('No se puede generar PDF de un borrador');
    }
    await this.assertNotOverwritingUnlinked(tenantId, invoice);
    if (invoice.issuedBy === 'holded') {
      // Emitida en Holded: su PDF es el legal (número y QR de Veri*Factu de Holded).
      return this.store(
        tenantId,
        invoiceId,
        invoice.invoiceNumber,
        await this.holded.downloadIssuedPdf(tenantId, invoiceId),
      );
    }
    const { tenant, owner, issuer, customer } = await this.parties(tenantId, invoice);

    // Pagada: fecha y forma del último cobro de verdad (no una compensación).
    const extras = await this.prisma.withTenant(async (tx) => {
      const lastPayment =
        invoice.status === 'paid'
          ? await tx.payment.findFirst({
              where: {
                invoiceId,
                status: 'succeeded',
                methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
              },
              orderBy: { paidAt: 'desc' },
              select: { paidAt: true, methodType: true },
            })
          : null;
      const payment: InvoicePaymentHint | null =
        (invoice.status === 'issued' || invoice.status === 'overdue') && invoice.customerId
          ? await loadInvoicePaymentHint(tx, tenantId, invoice.customerId)
          : null;
      return { lastPayment, payment };
    }, tenantId);
    const html = renderInvoiceHtml({
      invoice,
      issuer,
      customer,
      // El logo es el del negocio; una factura de un propietario va sin él.
      logo: owner ? null : await this.logoDataUri(tenant.portalLogoKey),
      brandColor: owner ? null : tenant.portalBrandColor,
      payment: extras.payment,
      // El día del cobro en la hora del negocio (a las 00:30 ya es el día siguiente).
      paid:
        invoice.status === 'paid'
          ? {
              at: todayInTimezone(
                tenant.timezone,
                extras.lastPayment?.paidAt ?? new Date(invoice.paidAt ?? invoice.updatedAt),
              )
                .toISOString()
                .slice(0, 10),
              method: extras.lastPayment?.methodType ?? null,
            }
          : null,
    });
    const { page, release } = await this.pdfBrowser.openPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      const pdfBuffer = await page.pdf({
        format: 'A4',
        margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
        printBackground: true,
      });
      return await this.store(tenantId, invoiceId, invoice.invoiceNumber, pdfBuffer);
    } finally {
      await release();
    }
  }

  /**
   * PDF del primer pago de un contrato firmado por enlace: la factura sin emitir
   * (sin número) y la fianza que va con ella, con el total y el plazo. No se
   * guarda: se hace cada vez que se pide. Null si la factura no es un primer
   * pago pendiente (o su justificante de fianza).
   */
  async renderPending(
    tenantId: string,
    invoiceId: string,
  ): Promise<{ pdf: Uint8Array; filename: string } | null> {
    const due = await this.prisma.withTenant(
      (tx) => loadPendingFirstPayment(tx, tenantId, invoiceId),
      tenantId,
    );
    if (!due) return null;
    const invoice = await this.invoices.detail(tenantId, due.invoiceId);
    const { tenant, owner, issuer, customer } = await this.parties(tenantId, invoice);
    const deadline = due.deadline
      ? `${new Intl.DateTimeFormat('es-ES', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          timeZone: 'Europe/Madrid',
        }).format(due.deadline)} a las ${new Intl.DateTimeFormat('es-ES', {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Europe/Madrid',
        }).format(due.deadline)}`
      : null;
    const html = renderInvoiceHtml({
      invoice,
      issuer,
      customer,
      logo: owner ? null : await this.logoDataUri(tenant.portalLogoKey),
      brandColor: owner ? null : tenant.portalBrandColor,
      pending: { deadline, deposit: due.deposit, total: due.total },
    });
    const { page, release } = await this.pdfBrowser.openPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({
        format: 'A4',
        margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
        printBackground: true,
      });
      const ref = (invoice.contractNumber ?? 'contrato').replace(/[^A-Za-z0-9-]/g, '_');
      return { pdf, filename: `primer-pago-${ref}.pdf` };
    } finally {
      await release();
    }
  }

  /**
   * Enlace para descargar (sin sesión) el PDF del primer pago, o null si la
   * factura no es un primer pago pendiente. Es el mismo enlace que el de la
   * factura: cuando se paga, lleva a la factura emitida.
   */
  async pendingDownloadUrl(tenantId: string, invoiceId: string): Promise<string | null> {
    const due = await this.prisma.withTenant(
      (tx) => loadPendingFirstPayment(tx, tenantId, invoiceId),
      tenantId,
    );
    if (!due) return null;
    return invoiceDownloadUrl(this.apiBaseUrl, this.downloadKey, tenantId, invoiceId);
  }

  /** Quién emite (el negocio o, en el plan Administrador, el propietario) y el cliente. */
  private async parties(tenantId: string, invoice: InvoiceDto) {
    const tenant = await this.prisma.withTenant(
      (tx) =>
        tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: {
            name: true,
            slug: true,
            taxId: true,
            country: true,
            billingEmail: true,
            billingLegalName: true,
            billingAddress: true,
            billingPostalCode: true,
            billingCity: true,
            timezone: true,
            portalLogoKey: true,
            portalBrandColor: true,
          },
        }),
      tenantId,
    );
    // Plan Administrador: emite el propietario (sus datos) por cuenta del tenant.
    const owner = invoice.ownerId
      ? await this.prisma.withTenant(
          (tx) =>
            tx.owner.findUnique({
              where: { id: invoice.ownerId ?? '' },
              select: {
                legalName: true,
                taxId: true,
                email: true,
                address: true,
                postalCode: true,
                city: true,
              },
            }),
          tenantId,
        )
      : null;
    const issuer = owner
      ? {
          name: owner.legalName,
          taxId: owner.taxId,
          country: tenant.country,
          billingEmail: owner.email,
          address: [owner.address, [owner.postalCode, owner.city].filter(Boolean).join(' ')]
            .filter(Boolean)
            .join(', '),
          managedBy: tenant.name,
        }
      : {
          // Nombre comercial arriba; en «Emisor», la razón social y el domicilio
          // fiscal (obligatorios en la factura, RD 1619/2012 art. 6).
          name: tenant.name,
          legalName: tenant.billingLegalName,
          taxId: tenant.taxId,
          country: tenant.country,
          billingEmail: tenant.billingEmail,
          address: [
            tenant.billingAddress,
            [tenant.billingPostalCode, tenant.billingCity].filter(Boolean).join(' '),
          ]
            .filter(Boolean)
            .join(', '),
        };
    // En una simplificada puede no haber destinatario (cliente no identificado).
    const row = invoice.customerId
      ? await this.prisma.withTenant(
          (tx) =>
            tx.customer.findUniqueOrThrow({
              where: { id: invoice.customerId as string },
              select: { ...BILL_TO_SELECT, email: true },
            }),
          tenantId,
        )
      : null;
    // Con «Facturar a otros datos», la factura va a nombre de esos datos.
    const party = row ? billToParty(row) : null;
    const customer =
      row && party ? { ...party, country: party.country ?? 'ES', email: row.email } : null;
    return { tenant, owner, issuer, customer };
  }

  /** El logo subido (no una dirección pegada: el servidor no descarga de fuera). */
  private async logoDataUri(key: string | null): Promise<string | null> {
    if (!key) return null;
    const mime = /\.png$/i.test(key) ? 'image/png' : /\.jpe?g$/i.test(key) ? 'image/jpeg' : null;
    if (!mime) return null;
    try {
      const bytes = await this.files.getObject({ bucket: 'public', key });
      if (bytes.length > 2 * 1024 * 1024) return null;
      return `data:${mime};base64,${bytes.toString('base64')}`;
    } catch (err) {
      this.logger.warn(`Logo ${key} sin leer: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * En recuperación, un objeto guardado cuya factura no lo tiene vinculado
   * (`pdf_url` a NULL) puede ser el original: no se sobrescribe. Se resuelve a
   * mano (`scripts/link-invoice-pdf`). Se comprueba antes de abrir Chromium y
   * de llamar a Holded.
   */
  private async assertNotOverwritingUnlinked(tenantId: string, invoice: InvoiceDto): Promise<void> {
    if (!recoveryBlocksExternal() || invoice.hasPdf) return;
    const key = invoicePdfKey(tenantId, invoice.id, invoice.invoiceNumber);
    if (!(await this.files.objectExists('invoices', key))) return;
    this.logger.error(`recovery_pdf_unlinked factura ${invoice.id}: ya hay un PDF sin vincular`);
    throw new ConflictException({
      code: INVOICE_PDF_UNLINKED,
      message:
        'Esta factura ya tiene un PDF guardado que no está vinculado. No se sobrescribe durante la recuperación: hay que revisarlo a mano.',
    });
  }

  /**
   * En recuperación, rehacer un PDF (pagada, devuelta…) conserva el anterior: lo
   * hace el almacén si guarda versiones y, si no, se copia antes. Si la copia
   * falla, no se escribe.
   */
  private async keepPrevious(tenantId: string, key: string): Promise<void> {
    if (!recoveryBlocksExternal()) return;
    if (!(await this.files.objectExists('invoices', key))) return;
    if (await this.files.keepsVersions('invoices')) return;
    const name = key.slice(key.lastIndexOf('/') + 1).replace(/\.pdf$/, '');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await this.files.copyObject(
      'invoices',
      key,
      `${tenantId}/invoices-previos/${name}/${stamp}-${randomUUID().slice(0, 8)}.pdf`,
    );
  }

  private async store(
    tenantId: string,
    invoiceId: string,
    invoiceNumber: string,
    pdfBuffer: Uint8Array,
  ): Promise<{ pdfUrl: string }> {
    const key = invoicePdfKey(tenantId, invoiceId, invoiceNumber);
    await this.keepPrevious(tenantId, key);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: pdfBuffer,
        ContentType: 'application/pdf',
      }),
    );
    const publicUrl = `${this.files.buildPublicUrl('invoices', key)}`;
    await this.invoices.attachPdf({ tenantId, invoiceId, pdfUrl: publicUrl });
    // Se guarda la forma "pública" (sin firmar) para poder re-firmarla más
    // tarde vía `presignFromPublicUrl` (y para el link que se manda en el
    // email de recordatorio de impago, que necesita seguir siendo válido
    // días después) — pero NUNCA se devuelve tal cual en la respuesta.
    const url = await this.files.getPresignedGetUrl('invoices', key, 300);
    return { pdfUrl: url };
  }
}
