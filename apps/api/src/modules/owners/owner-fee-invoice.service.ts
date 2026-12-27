import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OWNER_FEE_VAT_PCT, type OwnerStatementDto } from '@storageos/shared';

import { linkSecrets } from '../../common/crypto/link-keys';
import { formatEur } from '../../common/format';
import { invoiceDownloadKey, invoiceDownloadUrl } from '../../common/invoice-download-token';
import { isUniqueViolation } from '../../common/prisma-errors';
import { escapeHtml, tenantEmailShell } from '../../common/tenant-email-layout';
import { AuditService } from '../auth/audit.service';
import { InvoicesService } from '../billing/invoices.service';
import { CommunicationsService } from '../communications/communications.service';
import { PrismaService } from '../database/prisma.service';

import { dayLabel, ownerFeeLabel } from './owner-statement-template';
import { OwnerStatementsService, VOID_INVOICE_STATUSES } from './owner-statements.service';
import { OwnersService } from './owners.service';

import type { Env } from '../../config/env.schema';
import type { RequestMeta } from '../auth/auth.service';
import type { InvoiceStatus } from '@storageos/database';

/** Tipo de documento del NIF (DNI, NIE o CIF) para la ficha del cliente. */
function documentTypeFor(taxId: string): string {
  const c = taxId.trim().toUpperCase()[0] ?? '';
  if (/[0-9]/.test(c)) return 'dni';
  if ('XYZ'.includes(c)) return 'nie';
  return 'cif';
}

/**
 * Factura de los honorarios del administrador al propietario, desde una
 * liquidación guardada (plan Administrador).
 *
 * - La emite el NEGOCIO (serie y cadena Veri*Factu propias, o Holded si emite
 *   allí), no el propietario: es el administrador quien presta el servicio.
 * - El destinatario es un cliente de tipo empresa que representa al propietario
 *   (`customers.owner_id`), creado o actualizado con sus datos fiscales. No
 *   cuenta como inquilino.
 * - Base = honorarios de la liquidación, IVA al tipo general. Se da por cobrada
 *   («descontada de la liquidación»): el importe ya se restó de lo transferido.
 * - Una sola por liquidación; si la anterior se anuló o se rectificó entera, se
 *   puede emitir otra. Si la emisión falla, el borrador se anula sin número y
 *   la liquidación queda como estaba.
 */
@Injectable()
export class OwnerFeeInvoiceService {
  private readonly logger = new Logger(OwnerFeeInvoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly owners: OwnersService,
    private readonly statements: OwnerStatementsService,
    private readonly invoices: InvoicesService,
    private readonly communications: CommunicationsService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async issue(args: {
    tenantId: string;
    userId: string;
    ownerId: string;
    statementId: string;
    notify: boolean;
    meta: RequestMeta;
  }): Promise<OwnerStatementDto> {
    const statement = await this.statements.findSaved(
      args.tenantId,
      args.ownerId,
      args.statementId,
    );
    if (statement.feeInvoice && !VOID_INVOICE_STATUSES.has(statement.feeInvoice.status)) {
      throw new ConflictException({
        code: 'fee_invoice_exists',
        message: `Esta liquidación ya tiene su factura de honorarios (${statement.feeInvoice.invoiceNumber})`,
      });
    }
    if (statement.feeBase <= 0) {
      throw new BadRequestException({
        code: 'no_fee',
        message: 'Esta liquidación no tiene honorarios que facturar',
      });
    }
    const previousInvoiceId = statement.feeInvoice?.id ?? null;
    const customerId = await this.ensureCustomer(args.tenantId, args.ownerId);
    const period = `${dayLabel(statement.periodStart)} – ${dayLabel(statement.periodEnd)}`;

    const draft = await this.invoices.create({
      tenantId: args.tenantId,
      userId: args.userId,
      meta: args.meta,
      input: {
        invoiceType: 'F1',
        customerId,
        // De toda la empresa: los honorarios no son de un local concreto.
        facilityId: null,
        periodStart: statement.periodStart,
        periodEnd: statement.periodEnd,
        items: [
          {
            description: `${ownerFeeLabel(statement)} — liquidación ${period}`,
            quantity: 1,
            unitPrice: statement.feeBase,
            taxRate: OWNER_FEE_VAT_PCT,
            taxCategory: 'S1',
          },
        ],
        notes: `Descontada de la liquidación al propietario del periodo ${period}.`,
        verifactuMode: 'verifactu',
      },
    });

    // Reserva la liquidación para esta factura: dos clics a la vez = una sola.
    const claimed = await this.prisma.withTenant(
      (tx) =>
        tx.ownerStatement.updateMany({
          where: {
            id: args.statementId,
            ownerId: args.ownerId,
            OR: [
              { feeInvoiceId: null },
              { feeInvoice: { status: { in: [...VOID_INVOICE_STATUSES] as InvoiceStatus[] } } },
            ],
          },
          data: { feeInvoiceId: draft.id },
        }),
      args.tenantId,
    );
    if (claimed.count === 0) {
      await this.discardDraft(args, draft.id);
      throw new ConflictException({
        code: 'fee_invoice_exists',
        message: 'Esta liquidación ya tiene su factura de honorarios',
      });
    }

    let issued: Awaited<ReturnType<InvoicesService['issue']>>;
    try {
      issued = await this.invoices.issue({
        tenantId: args.tenantId,
        userId: args.userId,
        invoiceId: draft.id,
        meta: args.meta,
      });
    } catch (err) {
      await this.prisma
        .withTenant(
          (tx) =>
            tx.ownerStatement.updateMany({
              where: { id: args.statementId, feeInvoiceId: draft.id },
              data: { feeInvoiceId: previousInvoiceId },
            }),
          args.tenantId,
        )
        .catch(() => undefined);
      await this.discardDraft(args, draft.id);
      throw err;
    }

    // Ya se restó de lo transferido al propietario: queda cobrada.
    if (issued.status === 'issued' || issued.status === 'overdue') {
      try {
        await this.invoices.markPaidManually({
          tenantId: args.tenantId,
          userId: args.userId,
          invoiceId: issued.id,
          meta: args.meta,
          input: {
            amount: issued.total,
            methodType: 'other',
            notes: `Descontada de la liquidación al propietario (${period})`,
            overridePaymentInFlight: true,
          },
        });
      } catch (err) {
        this.logger.warn(
          `Factura de honorarios ${issued.invoiceNumber}: no se pudo dar por cobrada: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'owner.fee_invoice_issued',
      entityType: 'Owner',
      entityId: args.ownerId,
      changes: {
        statementId: args.statementId,
        invoiceId: issued.id,
        invoiceNumber: issued.invoiceNumber,
        total: issued.total,
      },
    });

    if (args.notify) await this.notifyOwner(args, issued, period);
    return this.statements.findSaved(args.tenantId, args.ownerId, args.statementId);
  }

  /**
   * Cliente del negocio que representa al propietario, creado o actualizado
   * con sus datos fiscales actuales. No es un inquilino (ver `ownerId`).
   */
  async ensureCustomer(tenantId: string, ownerId: string): Promise<string> {
    const owner = await this.owners.findOrThrow(tenantId, ownerId);
    const data = {
      customerType: 'business' as const,
      companyName: owner.legalName,
      documentType: documentTypeFor(owner.taxId),
      documentNumber: owner.taxId,
      email: owner.email,
      phone: owner.phone,
      address: owner.address,
      city: owner.city,
      postalCode: owner.postalCode,
    };
    const find = () =>
      this.prisma.withTenant(
        (tx) =>
          tx.customer.findFirst({ where: { ownerId, deletedAt: null }, select: { id: true } }),
        tenantId,
      );
    const existing = await find();
    if (existing) {
      await this.prisma.withTenant(
        (tx) => tx.customer.update({ where: { id: existing.id }, data }),
        tenantId,
      );
      return existing.id;
    }
    try {
      const created = await this.prisma.withTenant(
        (tx) =>
          tx.customer.create({
            data: { ...data, tenantId, ownerId, tags: ['propietario'] },
            select: { id: true },
          }),
        tenantId,
      );
      return created.id;
    } catch (err) {
      // Otra petición lo acaba de crear (índice único parcial por propietario).
      if (!isUniqueViolation(err)) throw err;
      const again = await find();
      if (!again) throw err;
      return again.id;
    }
  }

  private async discardDraft(
    args: { tenantId: string; userId: string; meta: RequestMeta },
    invoiceId: string,
  ): Promise<void> {
    await this.invoices
      .cancel({
        tenantId: args.tenantId,
        userId: args.userId,
        invoiceId,
        input: { reason: 'No se pudo emitir la factura de honorarios de la liquidación' },
        meta: args.meta,
      })
      .catch(() => undefined);
  }

  /** Correo al propietario con el enlace de la factura (no lleva adjuntos). */
  private async notifyOwner(
    args: { tenantId: string; ownerId: string },
    invoice: { id: string; invoiceNumber: string; total: number },
    period: string,
  ): Promise<void> {
    try {
      const owner = await this.owners.findOrThrow(args.tenantId, args.ownerId);
      if (!owner.email) return;
      const tenant = await this.prisma.withTenant(
        (tx) =>
          tx.tenant.findUniqueOrThrow({
            where: { id: args.tenantId },
            select: { name: true, portalLogoUrl: true, portalBrandColor: true },
          }),
        args.tenantId,
      );
      const url = invoiceDownloadUrl(
        this.config.get('API_BASE_URL', { infer: true }),
        invoiceDownloadKey(linkSecrets(this.config)),
        args.tenantId,
        invoice.id,
      );
      const total = formatEur(invoice.total);
      const html = [
        `<p>Hola, ${escapeHtml(owner.legalName)}:</p>`,
        `<p>Te enviamos la factura ${escapeHtml(invoice.invoiceNumber)} de los honorarios de administración del periodo ${escapeHtml(period)}, por ${escapeHtml(total)} (IVA incluido).</p>`,
        `<p>No tienes que pagarla: ya está descontada de la liquidación de ese periodo.</p>`,
        `<p><a href="${escapeHtml(url)}">Descargar la factura en PDF</a></p>`,
        `<p>${escapeHtml(tenant.name)}</p>`,
      ].join('');
      const text = [
        `Hola, ${owner.legalName}:`,
        '',
        `Te enviamos la factura ${invoice.invoiceNumber} de los honorarios de administración del periodo ${period}, por ${total} (IVA incluido).`,
        'No tienes que pagarla: ya está descontada de la liquidación de ese periodo.',
        '',
        `Descárgala en PDF: ${url}`,
        '',
        tenant.name,
      ].join('\n');
      await this.communications.sendImmediate({
        tenantId: args.tenantId,
        channel: 'email',
        recipient: owner.email,
        subject: `Factura de honorarios ${invoice.invoiceNumber} — ${tenant.name}`,
        bodyHtml: tenantEmailShell(
          { name: tenant.name, logoUrl: tenant.portalLogoUrl, brandColor: tenant.portalBrandColor },
          html,
        ),
        bodyText: text,
        invoiceId: invoice.id,
        source: 'owner.fee_invoice',
      });
    } catch (err) {
      this.logger.warn(
        `Correo de la factura de honorarios ${invoice.invoiceNumber}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
