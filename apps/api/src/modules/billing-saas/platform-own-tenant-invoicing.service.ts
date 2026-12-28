import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { todayInTimezone } from '../../common/format';
import { InvoicePdfService } from '../billing/invoice-pdf.service';
import { InvoicesService, lockInvoiceRow } from '../billing/invoices.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';

import type { Invoice, Prisma } from '@storageos/database';
import type { PaymentMethodTypeValue } from '@storageos/shared';

/** Línea de la factura de suscripción (importes con IVA ya repartidos). */
export interface OwnTenantLine {
  description: string;
  quantity: number;
  baseAmount: number;
  taxRate: number;
}

export interface OwnTenantIssued {
  invoiceId: string;
  invoiceNumber: string;
  issueDate: Date;
  subtotal: number;
  taxAmount: number;
  total: number;
  /** Clave del PDF en el bucket de facturas (null si no se pudo generar). */
  pdfKey: string | null;
}

/** Cobro de la suscripción que se factura en el negocio propio. */
interface OwnTenantIssueArgs {
  ownTenantId: string;
  payment: {
    id: string;
    provider: string;
    paidAt: Date | null;
    periodStart: Date | null;
    periodEnd: Date | null;
    tenantId: string;
  };
  lines: OwnTenantLine[];
  /** Lo cobrado (IVA incluido): la factura sale por este total, al céntimo. */
  grossTotal?: number;
  /** Nota de la factura: descripción de la operación en Veri*Factu. */
  notes?: string;
}

const SYSTEM_META = {};

/** Un borrador de sustitutiva más nuevo que esto puede ser de otra corrección en marcha. */
const SUBSTITUTE_IN_PROGRESS_MS = 2 * 60_000;

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Solo se sustituye una factura de suscripción cobrada entera y sin devoluciones. */
function assertSubstitutable(inv: {
  status: string;
  amountRefunded: unknown;
  platformPaymentId: string | null;
}): void {
  if (inv.status !== 'paid' || !inv.platformPaymentId) {
    throw new BadRequestException({
      code: 'invoice_not_substitutable',
      message: 'Solo se corrigen así las facturas de suscripción cobradas y sin abonos',
    });
  }
  if (Number(inv.amountRefunded ?? 0) > 0) {
    throw new BadRequestException({
      code: 'invoice_partially_credited',
      message: 'La factura tiene devoluciones: no se puede sustituir',
    });
  }
}

/** Tipo de documento del NIF (DNI, NIE o CIF) para la ficha del cliente. */
function documentTypeFor(taxId: string | null): string | null {
  if (!taxId) return null;
  const c = taxId.trim().toUpperCase()[0] ?? '';
  if (/[0-9]/.test(c)) return 'dni';
  if ('XYZ'.includes(c)) return 'nie';
  return 'cif';
}

/** Forma de pago de la factura según el origen del cobro de la suscripción. */
function methodFor(provider: string): PaymentMethodTypeValue {
  switch (provider) {
    case 'stripe':
    case 'redsys':
      return 'card';
    case 'sepa':
      return 'sepa_debit';
    case 'cash':
      return 'cash';
    case 'bank_transfer':
      return 'bank_transfer';
    default:
      return 'other';
  }
}

/**
 * Emite la factura de suscripción como factura NORMAL del tenant propio de la
 * sociedad emisora (el «negocio propio» de los ajustes): mismo NIF, misma
 * cadena Veri*Factu, mismo modo de emisión (app o Holded) y misma exportación
 * para la asesoría que sus facturas de trasteros. El tenant cobrado es un
 * cliente de ese tenant propio.
 *
 * Usa `ModuleRef` para no importar `BillingModule` (ciclo Billing → Payments →
 * BillingSaas).
 */
@Injectable()
export class PlatformOwnTenantInvoicingService {
  private readonly logger = new Logger(PlatformOwnTenantInvoicingService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly moduleRef: ModuleRef,
    private readonly files: FilesService,
  ) {}

  private get invoices(): InvoicesService {
    return this.moduleRef.get(InvoicesService, { strict: false });
  }

  private get pdf(): InvoicePdfService {
    return this.moduleRef.get(InvoicePdfService, { strict: false });
  }

  /**
   * Factura el pago en el tenant propio. Idempotente: si el pago ya tiene su
   * factura (`invoices.platform_payment_id`), la retoma donde se quedó
   * (borrador sin emitir, emitida sin cobrar).
   */
  async issue(args: OwnTenantIssueArgs): Promise<OwnTenantIssued> {
    const { ownTenantId, payment } = args;
    if (payment.tenantId === ownTenantId) {
      throw new BadRequestException({
        code: 'own_tenant_self_invoice',
        message: 'El negocio propio no se factura a sí mismo',
      });
    }

    // Reserva del pago mientras se factura (crear, emitir y anotar el cobro): dos
    // procesos a la vez (webhook, pago manual, tarea de reparación) no emiten dos
    // facturas ni toman por fallo que la otra se adelantara. Caduca a los 10 min.
    const claimedAt = new Date();
    const claimed = await this.admin.tenantSubscriptionPayment.updateMany({
      where: {
        id: payment.id,
        OR: [
          { invoicingClaimedAt: null },
          { invoicingClaimedAt: { lt: new Date(claimedAt.getTime() - 10 * 60_000) } },
        ],
      },
      data: { invoicingClaimedAt: claimedAt },
    });
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'invoicing_in_progress',
        message: 'Este pago se está facturando',
      });
    }
    let row: Invoice;
    try {
      row = await this.issueClaimed(args);
    } finally {
      // Solo la suya: si caducó, la reserva ya es de otro proceso.
      await this.admin.tenantSubscriptionPayment.updateMany({
        where: { id: payment.id, invoicingClaimedAt: claimedAt },
        data: { invoicingClaimedAt: null },
      });
    }

    return {
      invoiceId: row.id,
      invoiceNumber: row.invoiceNumber,
      issueDate: row.issueDate ?? new Date(),
      subtotal: Number(row.subtotal),
      taxAmount: Number(row.taxAmount),
      total: Number(row.total),
      pdfKey: await this.pdfKeyFor(ownTenantId, row.id),
    };
  }

  /** Crea (o retoma) la factura del pago, la emite y anota su cobro. Con el pago reservado. */
  private async issueClaimed(args: OwnTenantIssueArgs): Promise<Invoice> {
    const { ownTenantId, payment } = args;
    let invoice = await this.admin.invoice.findUnique({
      where: { platformPaymentId: payment.id },
      select: { id: true, status: true },
    });

    if (!invoice) {
      const customerId = await this.ensureCustomer(ownTenantId, payment.tenantId);
      // Día del periodo en hora de España (el 1 a las 00:30 es el día 1, no el 31).
      const day = (d: Date | null) =>
        d ? todayInTimezone('Europe/Madrid', d).toISOString().slice(0, 10) : undefined;
      const periodStart = day(payment.periodStart);
      const periodEnd = day(payment.periodEnd);
      const draft = await this.invoices.create({
        tenantId: ownTenantId,
        userId: null,
        meta: SYSTEM_META,
        // Ya ligada a su pago al crearse: un corte no deja un borrador suelto.
        platformPaymentId: payment.id,
        input: {
          invoiceType: 'F1',
          verifactuMode: 'verifactu',
          customerId,
          // La suscripción de un tenant no es de ningún local del negocio propio.
          facilityId: null,
          ...(periodStart ? { periodStart } : {}),
          ...(periodEnd ? { periodEnd } : {}),
          ...(args.notes ? { notes: args.notes } : {}),
          items: args.lines.map((l) => ({
            description: l.description,
            quantity: l.quantity || 1,
            unitPrice: round2(l.baseAmount / (l.quantity || 1)),
            taxRate: l.taxRate,
          })),
        },
      });
      invoice = { id: draft.id, status: 'draft' };
    }

    if (invoice.status === 'draft') {
      if (args.grossTotal !== undefined) await this.alignDraftTotal(invoice.id, args.grossTotal);
      await this.invoices.issue({
        tenantId: ownTenantId,
        userId: null,
        invoiceId: invoice.id,
        meta: SYSTEM_META,
      });
    }

    let row = await this.admin.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    if (row.status === 'draft') {
      throw new BadRequestException({
        code: 'own_tenant_invoice_not_issued',
        message: 'La factura de suscripción no se ha podido emitir en el negocio propio',
      });
    }
    // Ya está cobrada: se registra el cobro en la factura.
    const pending = round2(
      Number(row.total) - Number(row.amountPaid) + Number(row.amountRefunded ?? 0),
    );
    if ((row.status === 'issued' || row.status === 'overdue') && pending > 0) {
      await this.invoices.markPaidManually({
        tenantId: ownTenantId,
        userId: null,
        invoiceId: row.id,
        meta: SYSTEM_META,
        input: {
          amount: pending,
          methodType: methodFor(payment.provider),
          ...(payment.paidAt ? { paidAt: payment.paidAt.toISOString() } : {}),
          notes: 'Cobro de la suscripción a TrasterOS',
          allowPartialNonCash: true,
          overridePaymentInFlight: true,
          allowInSepaRemittance: true,
        },
      });
      row = await this.admin.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    }
    return row;
  }

  /**
   * Devuelve dinero de una factura de suscripción del negocio propio (reembolso
   * de Stripe, contracargo perdido, adeudo SEPA devuelto): se registra como
   * reembolso y la factura recibe su rectificativa de abono automática (que se
   * copia sola a la suscripción del tenant).
   */
  async refund(args: {
    ownTenantId: string;
    invoiceId: string;
    amount: number;
    reason: string;
  }): Promise<void> {
    await this.invoices.refund({
      tenantId: args.ownTenantId,
      userId: null,
      invoiceId: args.invoiceId,
      meta: SYSTEM_META,
      input: { amount: round2(args.amount), reason: args.reason },
    });
  }

  /** Clave del PDF de una factura del tenant propio (lo genera si hace falta). */
  async pdfKeyFor(ownTenantId: string, invoiceId: string, force = false): Promise<string | null> {
    try {
      let row = await this.admin.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        select: { pdfUrl: true },
      });
      if (!row.pdfUrl || force) {
        await this.pdf.generate(ownTenantId, invoiceId);
        row = await this.admin.invoice.findUniqueOrThrow({
          where: { id: invoiceId },
          select: { pdfUrl: true },
        });
      }
      const prefix = this.files.buildPublicUrl('invoices', '');
      return row.pdfUrl?.startsWith(prefix) ? row.pdfUrl.slice(prefix.length) : null;
    } catch (err) {
      this.logger.warn(
        `PDF de la factura ${invoiceId} del negocio propio: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Cuadra el borrador con lo cobrado. El motor de facturas calcula el IVA de
   * cada línea sobre su base redondeada, así que con IVA incluido el total puede
   * salir un céntimo arriba o abajo de lo cobrado (49,00 € → 49,01 €). La
   * diferencia (como mucho un céntimo por línea) va a la cuota de la línea de
   * mayor importe: base y tipo no cambian y total = cobrado.
   */
  private async alignDraftTotal(invoiceId: string, grossTotal: number): Promise<void> {
    const toCents = (n: unknown) => Math.round(Number(n) * 100);
    await this.admin.$transaction(async (tx) => {
      const inv = await tx.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        select: {
          status: true,
          total: true,
          taxAmount: true,
          items: { select: { id: true, total: true, taxAmount: true, taxRate: true } },
        },
      });
      if (inv.status !== 'draft') return;
      const diff = Math.round(grossTotal * 100) - toCents(inv.total);
      if (diff === 0) return;
      const taxed = inv.items.filter((i) => Number(i.taxRate) > 0);
      if (taxed.length === 0 || Math.abs(diff) > inv.items.length) {
        throw new BadRequestException({
          code: 'own_tenant_total_mismatch',
          message: `La factura del negocio propio no cuadra con lo cobrado (${(toCents(inv.total) / 100).toFixed(2)} frente a ${grossTotal.toFixed(2)})`,
        });
      }
      const target = taxed.reduce((a, b) =>
        Math.abs(toCents(b.total)) > Math.abs(toCents(a.total)) ? b : a,
      );
      await tx.invoiceItem.update({
        where: { id: target.id },
        data: {
          taxAmount: (toCents(target.taxAmount) + diff) / 100,
          total: (toCents(target.total) + diff) / 100,
        },
      });
      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          taxAmount: (toCents(inv.taxAmount) + diff) / 100,
          total: (toCents(inv.total) + diff) / 100,
        },
      });
    });
  }

  /**
   * Sustituye una factura de suscripción ya cobrada del negocio propio (para
   * corregir los datos del cliente): rectificativa por sustitución con los
   * mismos importes y los datos fiscales actuales del tenant. El cobro pasa a la
   * sustitutiva (que queda pagada) y la original queda sustituida. Devuelve el
   * id de la sustitutiva.
   *
   * El borrador se prepara antes sin tocar la original; el traspaso del cobro,
   * la numeración y el cambio de estado van en UNA transacción (la de la
   * emisión). Un corte a mitad deja la original como estaba y, como mucho, un
   * borrador sin número que retira la repetición o la tarea de reparación.
   */
  async substitute(args: {
    ownTenantId: string;
    invoiceId: string;
    tenantId: string;
    reason: string;
  }): Promise<string> {
    const original = await this.admin.invoice.findUniqueOrThrow({
      where: { id: args.invoiceId },
      select: {
        id: true,
        status: true,
        amountRefunded: true,
        platformPaymentId: true,
        items: {
          orderBy: { position: 'asc' },
          select: {
            description: true,
            quantity: true,
            unitPrice: true,
            taxRate: true,
            taxCategory: true,
            taxAmount: true,
            total: true,
          },
        },
      },
    });
    assertSubstitutable(original);
    await this.discardStaleSubstitutes({
      originalId: original.id,
      olderThanMs: SUBSTITUTE_IN_PROGRESS_MS,
    });
    const inProgress = await this.admin.invoice.count({
      where: {
        tenantId: args.ownTenantId,
        rectifiesInvoiceId: original.id,
        correctionMethod: 'by_substitution',
        status: 'draft',
        deletedAt: null,
      },
    });
    if (inProgress > 0) {
      throw new ConflictException({
        code: 'substitution_in_progress',
        message: 'Esta factura se está corrigiendo ahora mismo: espera un par de minutos',
      });
    }
    // Los datos actuales del tenant van al cliente (y de ahí a la sustitutiva).
    await this.ensureCustomer(args.ownTenantId, args.tenantId);
    const draft = await this.invoices.rectify({
      originalInvoiceId: original.id,
      tenantId: args.ownTenantId,
      userId: null,
      meta: SYSTEM_META,
      allowPaidOriginal: true,
      input: {
        rectificationType: 'R4',
        correctionMethod: 'by_substitution',
        reason: args.reason,
        items: original.items.map((it) => ({
          description: it.description,
          quantity: Number(it.quantity),
          unitPrice: Number(it.unitPrice),
          taxRate: Number(it.taxRate),
          taxCategory: it.taxCategory as never,
        })),
      },
    });
    try {
      await this.copyAmounts(draft.id, original.items);
      await this.invoices.issue({
        tenantId: args.ownTenantId,
        userId: null,
        invoiceId: draft.id,
        meta: SYSTEM_META,
        beforeIssue: (tx) => this.moveCharge(tx, original.id, draft.id),
      });
      return draft.id;
    } catch (err) {
      const now = await this.admin.invoice.findUnique({
        where: { id: draft.id },
        select: { status: true },
      });
      if (now && now.status !== 'draft' && now.status !== 'cancelled') {
        // Emitida: falló algo de después (el envío a la AEAT lo retoma su tarea).
        this.logger.error(
          `Sustitutiva ${draft.id} emitida, con un fallo posterior: ${err instanceof Error ? err.message : String(err)}`,
        );
        return draft.id;
      }
      await this.discardStaleSubstitutes({ draftId: draft.id }).catch(() => undefined);
      throw err;
    }
  }

  /** Mismos importes al céntimo que la original (pudo cuadrarse con lo cobrado). */
  private async copyAmounts(
    draftId: string,
    source: { taxAmount: Prisma.Decimal; total: Prisma.Decimal }[],
  ): Promise<void> {
    await this.admin.$transaction(async (tx) => {
      const items = await tx.invoiceItem.findMany({
        where: { invoiceId: draftId },
        orderBy: { position: 'asc' },
        select: { id: true },
      });
      for (const [i, it] of items.entries()) {
        const src = source[i];
        if (!src) continue;
        await tx.invoiceItem.update({
          where: { id: it.id },
          data: { taxAmount: src.taxAmount, total: src.total },
        });
      }
      const cents = (n: unknown) => Math.round(Number(n) * 100);
      const tax = source.reduce((acc, it) => acc + cents(it.taxAmount), 0);
      const total = source.reduce((acc, it) => acc + cents(it.total), 0);
      await tx.invoice.update({
        where: { id: draftId },
        data: { taxAmount: tax / 100, total: total / 100, subtotal: (total - tax) / 100 },
      });
    });
  }

  /**
   * Pasa el cobro (y el enlace con el pago de la suscripción) de la original a
   * su sustitutiva, dentro de la transacción que la emite. Vuelve a comprobar la
   * original con la fila bloqueada: pudo entrar una devolución entretanto.
   */
  private async moveCharge(
    tx: Prisma.TransactionClient,
    originalId: string,
    draftId: string,
  ): Promise<void> {
    await lockInvoiceRow(tx, originalId);
    const original = await tx.invoice.findUniqueOrThrow({
      where: { id: originalId },
      select: { status: true, amountPaid: true, amountRefunded: true, platformPaymentId: true },
    });
    assertSubstitutable(original);
    // La original deja de estar cobrada; al emitirse la otra queda «Sustituida».
    await tx.invoice.update({
      where: { id: originalId },
      data: { amountPaid: 0, status: 'issued', paidAt: null, platformPaymentId: null },
    });
    await tx.payment.updateMany({
      where: { invoiceId: originalId },
      data: { invoiceId: draftId },
    });
    await tx.invoice.update({
      where: { id: draftId },
      data: { amountPaid: original.amountPaid, platformPaymentId: original.platformPaymentId },
    });
  }

  /**
   * Retira borradores de sustitutivas que un corte dejó sin emitir (sin número y
   * sin cobro: la original no se tocó). Mientras existen impiden sustituir o
   * abonar la original. Devuelve cuántos.
   */
  async discardStaleSubstitutes(
    args: { draftId: string } | { originalId?: string; olderThanMs: number },
  ): Promise<number> {
    const originalId = 'originalId' in args ? args.originalId : undefined;
    const { count } = await this.admin.invoice.updateMany({
      where: {
        ...('draftId' in args
          ? { id: args.draftId }
          : { createdAt: { lt: new Date(Date.now() - args.olderThanMs) } }),
        status: 'draft',
        correctionMethod: 'by_substitution',
        platformPaymentId: null,
        rectifiesInvoice: {
          ...(originalId ? { id: originalId } : {}),
          platformPaymentId: { not: null },
          status: { not: 'issued' },
        },
      },
      data: { status: 'cancelled', cancelledAt: new Date() },
    });
    return count;
  }

  /**
   * Cliente del tenant propio que representa al tenant cobrado, creado o
   * actualizado con sus datos de facturación actuales.
   */
  async ensureCustomer(ownTenantId: string, tenantId: string): Promise<string> {
    const t = await this.admin.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        name: true,
        billingLegalName: true,
        taxId: true,
        billingEmail: true,
        billingAddress: true,
        billingCity: true,
        billingPostalCode: true,
        country: true,
      },
    });
    const data = {
      customerType: 'business' as const,
      companyName: t.billingLegalName?.trim() || t.name,
      documentType: documentTypeFor(t.taxId),
      documentNumber: t.taxId,
      email: t.billingEmail,
      address: t.billingAddress,
      city: t.billingCity,
      postalCode: t.billingPostalCode,
      country: t.country,
    };
    const existing = await this.admin.customer.findFirst({
      where: { tenantId: ownTenantId, platformTenantId: tenantId, deletedAt: null },
      select: { id: true },
    });
    if (existing) {
      await this.admin.customer.update({ where: { id: existing.id }, data });
      return existing.id;
    }
    const created = await this.admin.customer.create({
      data: { ...data, tenantId: ownTenantId, platformTenantId: tenantId, tags: ['suscripcion'] },
      select: { id: true },
    });
    return created.id;
  }
}
