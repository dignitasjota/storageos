import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  effectiveMoveOutDate,
  NON_CASH_PAYMENT_METHODS,
  proratedMonthly,
  rentTax,
} from '@storageos/shared';

import { ADVANCE_PAYMENT_TTL_MS, discardExpiredAdvances } from '../../common/advance-invoices';
import { depositWasCollected } from '../../common/deposit-collected';
import { emailLocale, formatDateLong, formatEur, todayInTimezone } from '../../common/format';
import { lastBilledPeriodWhere, nextContractCharge } from '../../common/next-charge';
import { isPendingPreOpening } from '../../common/pre-opening';
import { pendingPriceChanges } from '../../common/price-changes';
import { IdlePdfBrowser } from '../../common/puppeteer';
import { PAYABLE_INVOICE_WHERE } from '../../common/sepa-remittance-guard';
import { AuditService } from '../auth/audit.service';
import { InvoicesService } from '../billing/invoices.service';
import { ContractsService } from '../contracts/contracts.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { FilesService } from '../files/files.service';
import { NotificationsService } from '../notifications/notifications.service';

import { renderPaymentReceiptHtml } from './portal-receipt-template';

import type {
  PortalAdvanceOptionDto,
  PortalContractDetailDto,
  PortalDownloadDto,
  PortalMoveOutPreviewDto,
} from '@storageos/shared';

const DAY = 86_400_000;
const ADVANCE_MONTHS = [3, 6, 12] as const;
const cents = (n: number) => Math.round(n * 100) / 100;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** Base más su IVA, redondeado como una línea de factura. */
const withVat = (base: number, rate: number) => cents(base + cents((base * rate) / 100));

const METHOD_LABELS: Record<string, { es: string; en: string }> = {
  card: { es: 'Tarjeta', en: 'Card' },
  sepa_debit: { es: 'Domiciliación SEPA', en: 'SEPA direct debit' },
  bank_transfer: { es: 'Transferencia', en: 'Bank transfer' },
  cash: { es: 'Efectivo', en: 'Cash' },
  bizum: { es: 'Bizum', en: 'Bizum' },
};

/**
 * Lo que el inquilino consulta o hace sobre un contrato suyo: la ficha, qué
 * pasa si se da de baja, pedir la renovación, pagar meses por adelantado y el
 * recibo de un cobro. Todo comprueba antes que sea suyo.
 */
@Injectable()
export class PortalContractToolsService implements OnModuleDestroy {
  private readonly logger = new Logger(PortalContractToolsService.name);
  private readonly pdf = new IdlePdfBrowser();

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly contracts: ContractsService,
    private readonly invoices: InvoicesService,
    private readonly files: FilesService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.pdf.close();
  }

  async detail(
    tenantId: string,
    customerId: string,
    contractId: string,
  ): Promise<PortalContractDetailDto> {
    const c = await this.own(tenantId, customerId, contractId);
    const events = await this.admin.forTenant(tenantId).contractEvent.findMany({
      where: { contractId, eventType: { in: ['price_changed', 'note_added'] } },
      orderBy: { occurredAt: 'asc' },
      select: { eventType: true, payload: true, occurredAt: true },
    });
    const vat = rentTax(c.unit.unitType?.propertyKind).taxRate;
    const changes = events.flatMap((e) => {
      const p = (e.payload ?? {}) as { from?: unknown; to?: unknown };
      return e.eventType === 'price_changed' && Number.isFinite(Number(p.to)) && p.to != null
        ? [{ at: e.occurredAt, from: Number(p.from), to: Number(p.to) }]
        : [];
    });
    const first = changes[0]?.from;
    const priceHistory = [
      {
        date: ymd(c.startDate),
        monthlyWithVat: withVat(
          Number.isFinite(first) ? (first as number) : Number(c.priceMonthly),
          vat,
        ),
      },
      ...changes.map((x) => ({ date: ymd(x.at), monthlyWithVat: withVat(x.to, vat) })),
    ];
    return {
      contractId,
      cancellationNoticeDays: c.cancellationNoticeDays,
      billingIntervalMonths: c.billingIntervalMonths,
      priceHistory,
      canRequestRenewal: c.status === 'active' && !!c.endDate && !c.autoRenew,
      renewalRequested: events.some(
        (e) =>
          (e.payload as { kind?: string } | null)?.kind === 'renewal_request' &&
          e.occurredAt.getTime() > Date.now() - 30 * DAY,
      ),
    };
  }

  async requestRenewal(
    tenantId: string,
    customerId: string,
    contractId: string,
    months: number,
  ): Promise<PortalContractDetailDto> {
    const detail = await this.detail(tenantId, customerId, contractId);
    if (!detail.canRequestRenewal) {
      throw new BadRequestException({
        code: 'contract_not_renewable',
        message: 'Este contrato no necesita renovación',
      });
    }
    if (detail.renewalRequested) return detail;
    const c = await this.own(tenantId, customerId, contractId);
    const text = `El inquilino pide renovar ${months} meses desde su área de clientes`;
    await this.admin.contractEvent.create({
      data: {
        tenantId,
        contractId,
        eventType: 'note_added',
        payload: { kind: 'renewal_request', months, note: text },
        createdByUserId: null,
      },
    });
    await this.notifications
      .create(tenantId, {
        type: 'contract.renewal_requested',
        title: `Quiere renovar — ${c.unit.code}`,
        body: `${text}. Envíale la oferta de renovación desde la ficha del contrato.`,
        link: `/contracts/${contractId}`,
        contractId,
      })
      .catch(() => undefined);
    return { ...detail, renewalRequested: true };
  }

  async moveOutPreview(
    tenantId: string,
    customerId: string,
    contractId: string,
    requested: string,
  ): Promise<PortalMoveOutPreviewDto> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requested) || Number.isNaN(Date.parse(requested))) {
      throw new BadRequestException({ code: 'invalid_date', message: 'Fecha no válida' });
    }
    const c = await this.own(tenantId, customerId, contractId);
    const endDate = new Date(
      `${effectiveMoveOutDate(requested, c.moveOutEndOfMonth === true)}T00:00:00Z`,
    );
    const [open, billed, tenant] = await Promise.all([
      this.admin.invoice.findMany({
        where: { tenantId, contractId, deletedAt: null, ...PAYABLE_INVOICE_WHERE },
        select: { total: true, amountPaid: true },
      }),
      this.lastBilled(tenantId, contractId),
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { depositReturnDays: true },
      }),
    ]);
    const vat = rentTax(c.unit.unitType?.propertyKind).taxRate;
    const rent = withVat(Math.max(0, Number(c.priceMonthly) - Number(c.discountAmount)), vat);
    const insurance = withVat(
      Number(c.insurancePrice ?? 0),
      Number(c.insurancePlan?.taxRate ?? 21),
    );
    const today = todayInTimezone(c.unit.facility.timezone);
    let covered = billed;
    let freeMonthsRemaining = c.freeMonthsRemaining;
    let upcoming = 0;
    for (let i = 0; i < 24; i += 1) {
      const next = nextContractCharge(
        { ...c, endDate, coveredUntil: covered, freeMonthsRemaining },
        { rent, insurance },
        today,
      );
      if (!next) break;
      upcoming += next.amount;
      covered = next.periodEnd;
      if (next.freeMonth) freeMonthsRemaining -= 1;
    }
    const prepaidCredit = await this.contracts.prepaidCreditPreview(tenantId, contractId, endDate);
    return {
      endDate: ymd(endDate),
      pendingAmount: cents(open.reduce((s, i) => s + Number(i.total) - Number(i.amountPaid), 0)),
      upcomingAmount: cents(upcoming),
      prepaidCredit,
      depositAmount: Number(c.depositAmount),
      depositCollected: await depositWasCollected(this.admin, c.id),
      depositReturnDays: tenant?.depositReturnDays ?? 15,
    };
  }

  /** Meses que puede pagar por adelantado de cada contrato (vacío si ninguno). */
  async advanceOptions(tenantId: string, customerId: string): Promise<PortalAdvanceOptionDto[]> {
    const rows = await this.admin.contract.findMany({
      where: { tenantId, customerId, deletedAt: null, status: 'active' },
      select: { id: true },
    });
    const result: PortalAdvanceOptionDto[] = [];
    for (const row of rows) {
      const c = await this.own(tenantId, customerId, row.id);
      const plan = await this.advancePlan(tenantId, c);
      if (plan.length === 0) continue;
      result.push({
        contractId: c.id,
        unitCode: c.unit.code,
        options: plan.map(({ months, periodStart, periodEnd, total }) => ({
          months,
          periodStart,
          periodEnd,
          total,
        })),
      });
    }
    return result;
  }

  /**
   * Crea el borrador de los meses pagados por adelantado. Se convierte en
   * factura al cobrarse; si no se paga, se descarta.
   */
  async createAdvance(
    tenantId: string,
    customerId: string,
    contractId: string,
    months: number,
  ): Promise<{ invoiceId: string; total: number }> {
    const c = await this.own(tenantId, customerId, contractId);
    await discardExpiredAdvances(this.admin, tenantId, { contractId });
    const option = (await this.advancePlan(tenantId, c)).find((o) => o.months === months);
    if (!option) {
      throw new BadRequestException({
        code: 'advance_not_available',
        message: 'Ahora no se pueden pagar esos meses por adelantado',
      });
    }
    const dmy = (d: string) => d.split('-').reverse().join('/');
    const range = `del ${dmy(option.periodStart)} al ${dmy(option.periodEnd)}`;
    const period = { periodStart: option.periodStart, periodEnd: option.periodEnd };
    const draft = await this.invoices.create({
      tenantId,
      userId: null,
      meta: {},
      input: {
        invoiceType: 'F1',
        customerId,
        contractId,
        ...period,
        items: [
          {
            description: `Alquiler ${c.contractNumber} por adelantado, ${range}`,
            quantity: 1,
            unitPrice: option.rentBase,
            ...rentTax(c.unit.unitType?.propertyKind),
            relatedContractId: contractId,
            relatedUnitId: c.unitId,
            ...period,
          },
          ...(option.insuranceBase > 0
            ? [
                {
                  description: `Protección de contenido${
                    c.insurancePlan?.name ? ` — ${c.insurancePlan.name}` : ''
                  }, ${range}`,
                  quantity: 1,
                  unitPrice: option.insuranceBase,
                  taxRate: Number(c.insurancePlan?.taxRate ?? 21),
                  relatedContractId: contractId,
                  ...period,
                },
              ]
            : []),
        ],
        verifactuMode: 'verifactu',
      },
      issueOnPayment: true,
      advanceExpiresAt: new Date(Date.now() + ADVANCE_PAYMENT_TTL_MS),
    });
    // Se emitirá al cobrarse: si no se pudiera, el dinero quedaría sin factura.
    try {
      await this.invoices.assertCanIssue(tenantId, draft.id);
    } catch (err) {
      await this.admin
        .forTenant(tenantId)
        .invoice.update({ where: { id: draft.id }, data: { deletedAt: new Date() } });
      this.logger.warn(`[adelanto] contrato ${contractId}: ${String(err)}`);
      throw new BadRequestException({
        code: 'advance_not_available',
        message: 'Ahora no se puede pagar por adelantado: consúltalo con el negocio',
      });
    }
    await this.audit.write({
      tenantId,
      userId: null,
      action: 'invoice.advance_requested',
      entityType: 'Invoice',
      entityId: draft.id,
      changes: { contractId, months },
    });
    return { invoiceId: draft.id, total: draft.total };
  }

  /** Recibo en PDF de un cobro suyo. */
  async receipt(
    tenantId: string,
    customerId: string,
    paymentId: string,
  ): Promise<PortalDownloadDto> {
    const p = await this.admin.payment.findFirst({
      where: {
        id: paymentId,
        tenantId,
        customerId,
        status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
        methodType: { notIn: [...NON_CASH_PAYMENT_METHODS] },
      },
      include: {
        invoice: { select: { invoiceNumber: true, status: true } },
        customer: true,
        tenant: true,
      },
    });
    if (!p || !p.customer) {
      throw new NotFoundException({ code: 'payment_not_found', message: 'Pago no encontrado' });
    }
    const locale = emailLocale(p.customer.locale);
    const name =
      p.customer.companyName?.trim() ||
      [p.customer.firstName, p.customer.lastName].filter(Boolean).join(' ').trim();
    const address = [p.tenant.billingAddress, p.tenant.billingPostalCode, p.tenant.billingCity]
      .filter(Boolean)
      .join(', ');
    const html = renderPaymentReceiptHtml({
      locale,
      businessName: p.tenant.billingLegalName?.trim() || p.tenant.name,
      businessTaxId: p.tenant.taxId,
      businessAddress: address || null,
      customerName: name,
      customerTaxId: p.customer.documentNumber,
      invoiceNumber: p.invoice && p.invoice.status !== 'draft' ? p.invoice.invoiceNumber : null,
      paidOn: formatDateLong(p.paidAt ?? p.createdAt, p.tenant.timezone, locale),
      method: METHOD_LABELS[p.methodType]?.[locale] ?? p.methodType,
      amount: formatEur(Number(p.amount), locale),
      refunded: Number(p.refundedAmount) > 0 ? formatEur(Number(p.refundedAmount), locale) : null,
    });
    const body = await this.pdf.withPage(async (page) => {
      await page.setContent(html, { waitUntil: 'load' });
      return Buffer.from(
        await page.pdf({
          format: 'A5',
          margin: { top: '14mm', bottom: '14mm', left: '14mm', right: '14mm' },
        }),
      );
    });
    // En `exports/`: la limpieza diaria lo borra a los dos días.
    const key = `${tenantId}/exports/receipt-${paymentId}-${randomUUID()}.pdf`;
    await this.files.putObject({ bucket: 'reports', key, body, contentType: 'application/pdf' });
    return {
      url: await this.files.getPresignedGetUrl(
        'reports',
        key,
        300,
        locale === 'en' ? 'receipt.pdf' : 'recibo.pdf',
      ),
    };
  }

  private async advancePlan(
    tenantId: string,
    c: Awaited<ReturnType<PortalContractToolsService['own']>>,
  ) {
    // Solo una cuota mensual sin nada que la cambie por el camino.
    if (
      c.status !== 'active' ||
      c.billingIntervalMonths !== 1 ||
      c.endDate ||
      c.freeMonthsRemaining > 0 ||
      c.insuranceEndsOn ||
      isPendingPreOpening(c)
    ) {
      return [];
    }
    const [overdue, billed, changes] = await Promise.all([
      this.admin.invoice.count({
        where: { tenantId, contractId: c.id, deletedAt: null, status: 'overdue' },
      }),
      this.lastBilled(tenantId, c.id),
      pendingPriceChanges(this.admin, tenantId, { contractIds: [c.id] }),
    ]);
    if (overdue > 0) return [];
    const rentBaseMonthly = Math.max(0, Number(c.priceMonthly) - Number(c.discountAmount));
    const insuranceMonthly = c.insurancePlanId ? Number(c.insurancePrice ?? 0) : 0;
    const next = nextContractCharge(
      { ...c, coveredUntil: billed },
      { rent: rentBaseMonthly, insurance: insuranceMonthly },
      todayInTimezone(c.unit.facility.timezone),
    );
    if (!next || rentBaseMonthly <= 0) return [];
    const start = next.periodStart;
    const vat = rentTax(c.unit.unitType?.propertyKind).taxRate;
    return ADVANCE_MONTHS.flatMap((months) => {
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, 0));
      // Ni una cuota que cambie ni un descuento que caduque dentro.
      if ((changes.get(c.id) ?? []).some((x) => x.date <= end)) return [];
      if (c.discountExpiresAt && c.discountExpiresAt <= end) return [];
      const rentBase = proratedMonthly(rentBaseMonthly, ymd(start), ymd(end));
      const insuranceBase = proratedMonthly(insuranceMonthly, ymd(start), ymd(end));
      return [
        {
          months,
          periodStart: ymd(start),
          periodEnd: ymd(end),
          rentBase,
          insuranceBase,
          total: cents(
            withVat(rentBase, vat) + withVat(insuranceBase, Number(c.insurancePlan?.taxRate ?? 21)),
          ),
        },
      ];
    });
  }

  private async lastBilled(tenantId: string, contractId: string): Promise<Date | null> {
    const last = await this.admin.invoice.findFirst({
      where: {
        ...lastBilledPeriodWhere,
        tenantId,
        contractId,
        // Un adelanto aún sin cobrar no cuenta como facturado.
        NOT: { status: 'draft', advanceExpiresAt: { not: null } },
      },
      orderBy: { periodEnd: 'desc' },
      select: { periodEnd: true },
    });
    return last?.periodEnd ?? null;
  }

  /** El contrato, si es suyo y está en vigor (o 404). */
  private async own(tenantId: string, customerId: string, contractId: string) {
    const c = await this.admin.contract.findFirst({
      where: {
        id: contractId,
        tenantId,
        customerId,
        deletedAt: null,
        status: { in: ['active', 'ending'] },
      },
      include: {
        unit: {
          select: {
            code: true,
            facility: { select: { timezone: true } },
            unitType: { select: { propertyKind: true } },
          },
        },
        insurancePlan: { select: { name: true, taxRate: true } },
      },
    });
    if (!c) {
      throw new NotFoundException({
        code: 'contract_not_found',
        message: 'Contrato no encontrado',
      });
    }
    return c;
  }
}
