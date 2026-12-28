import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@storageos/database';
import {
  isValidSpanishTaxId,
  missingFiscalData,
  normalizeTaxId,
  platformInvoiceNet,
  platformInvoiceStatusLabel,
  platformInvoiceTypeLabel,
  platformSubscriptionConcept,
  isAddonPaymentDescription,
  type PlatformInvoicesPdfRepairDto,
  type PlatformInvoicesReviewDto,
  type PlatformInvoiceResendDto,
  type RectifyPlatformInvoiceInput,
  type TenantBillingDetailsDto,
  type TenantBillingDetailsInput,
} from '@storageos/shared';
import StripeSDK from 'stripe';

import { impersonationContext } from '../../common/async-context/impersonation-context';
import { csvCell } from '../../common/csv';
import { todayInTimezone, zonedDayStart, zonedNextDayStart } from '../../common/format';
import { isUniqueViolation } from '../../common/prisma-errors';
import { IdlePdfBrowser } from '../../common/puppeteer';
import { afterId, sweep } from '../../common/sweep';
import { assertTaxIdFree, lockTaxId, warnSharedTaxId } from '../../common/tax-id-unique';
import { DOMAIN_EVENTS, type DomainEventPayload } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { FilesService } from '../files/files.service';
import { StripeGateway } from '../payments/stripe.gateway';
import { EUR_FORMAT } from '../reports/generators/report-helpers';

import { PlatformHoldedService } from './platform-holded.service';
import { PlatformOwnTenantInvoicingService } from './platform-own-tenant-invoicing.service';
import { buildStripeInvoiceLines, splitGrossCents } from './stripe-invoice-lines';
import { subscriptionDueOf } from './subscription-due.loader';
import { tenantFiscalDataMissing } from './tenant-fiscal-data';

import type { InvoiceRecipientData } from '../../common/invoice-parties';
import type { Env } from '../../config/env.schema';
import type {
  PlatformBillingSettingsDto,
  PlatformInvoiceDto,
  PlatformInvoiceLineDto,
  UpdatePlatformBillingSettingsInput,
} from '@storageos/shared';

type StripeClient = InstanceType<typeof StripeSDK>;

/** Datos de una línea a persistir en `platform_invoice_lines`. */
interface LineData {
  kind: string;
  description: string;
  quantity: number;
  unitAmount: number;
  baseAmount: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  position: number;
}

/** Meses enteros entre dos fechas (día a día; un mes de 28 a 31 días cuenta uno). */
function monthsBetween(start: Date, end: Date): number {
  const m =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
  return Math.abs(end.getUTCDate() - start.getUTCDate()) <= 3 ? m : -1;
}

/** Estados de un cobro que se facturan (lo devuelto después va en su abono). */
const INVOICEABLE_PAYMENT_STATUSES: readonly string[] = ['paid', 'partially_refunded', 'refunded'];

/** Relaciones que necesita el DTO de una factura de plataforma. */
const INVOICE_INCLUDE = {
  lines: { orderBy: { position: 'asc' } },
  rectifiesInvoice: {
    select: { id: true, fullNumber: true, baseAmount: true, taxAmount: true, total: true },
  },
  rectifications: {
    select: { id: true, fullNumber: true, correctionMethod: true, total: true },
    orderBy: { issuedAt: 'asc' },
  },
} satisfies Prisma.PlatformInvoiceInclude;

/** Orden estable: las del mismo día (negocio propio, a medianoche) por su creación. */
const ISSUED_ORDER = (dir: 'asc' | 'desc') =>
  [
    { issuedAt: dir },
    { createdAt: dir },
  ] satisfies Prisma.PlatformInvoiceOrderByWithRelationInput[];

/** Factura del negocio propio emitida que no tiene su copia en las de suscripción. */
const ISSUED_WITHOUT_COPY = {
  status: { notIn: ['draft', 'cancelled'] },
  deletedAt: null,
  platformInvoice: { is: null },
} satisfies Prisma.InvoiceWhereInput;

/** Datos que pinta el PDF de una factura (o rectificativa) de plataforma. */
interface RenderInvoice {
  fullNumber: string;
  issuedAt: Date;
  tenantName: string;
  tenantTaxId: string | null;
  tenantAddress: string | null;
  planName: string | null;
  concept: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  baseAmount: unknown;
  taxRate: unknown;
  taxAmount: unknown;
  total: unknown;
  lines?: LineRow[];
  invoiceType?: string;
  rectifies?: { fullNumber: string; issuedAt: Date } | null;
  rectificationReason?: string | null;
  correctionMethod?: string | null;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
/** Euros con separador de miles siempre («1.490,00 €»; es-ES no lo pone con 4 cifras). */
const eur = (n: number): string => n.toLocaleString('es-ES', EUR_FORMAT);
const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
/** Fecha en hora de España (dd/mm/aaaa): el servidor puede estar en UTC. */
const madridDate = (d: Date): string =>
  new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(d);
/** Importe para CSV en español (coma decimal). */
const csvAmount = (n: number): string => n.toFixed(2).replace('.', ',');
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Margen entre dos reenvíos por correo de la misma factura. */
const RESEND_COOLDOWN_MS = 5 * 60_000;
/** Errores de emisión que no son un fallo (no se anotan en el cobro). */
const NOT_A_FAILURE = new Set([
  'platform_billing_disabled',
  'payment_not_paid',
  'payment_not_found',
  'payment_zero_amount',
  'invoicing_in_progress',
]);

/** Código y mensaje legibles de un error (HttpException de Nest o error genérico). */
function errorInfo(err: unknown): { code: string | null; message: string } {
  if (err instanceof HttpException) {
    const res = err.getResponse() as { code?: string; message?: string | string[] } | string;
    if (typeof res === 'string') return { code: null, message: res };
    const msg = Array.isArray(res.message) ? res.message.join(', ') : res.message;
    return { code: res.code ?? null, message: msg ?? err.message };
  }
  return { code: null, message: err instanceof Error ? err.message : String(err) };
}

/**
 * Facturación del SaaS: TrasterOS emite facturas de suscripción a sus tenants.
 * Distinto de las facturas del tenant a sus inquilinos (Fase 4 / Veri*Factu).
 * Numeración propia (solo en pruebas, sin Veri*Factu) o emitidas por el negocio
 * propio (`own_tenant_id`), que las registra en Veri*Factu.
 */
@Injectable()
export class PlatformInvoicesService implements OnModuleDestroy {
  private readonly logger = new Logger(PlatformInvoicesService.name);
  private readonly aeatRealMode: boolean;
  private readonly pdfBrowser = new IdlePdfBrowser();
  private readonly stripe: StripeClient;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly files: FilesService,
    private readonly email: EmailService,
    private readonly stripeGateway: StripeGateway,
    private readonly holded: PlatformHoldedService,
    private readonly ownTenant: PlatformOwnTenantInvoicingService,
    config: ConfigService<Env, true>,
  ) {
    this.aeatRealMode = config.get('AEAT_MODE', { infer: true }) !== 'stub';
    this.stripe = stripeGateway.getClient();
  }

  // ---- config del emisor ----

  async getSettings(): Promise<PlatformBillingSettingsDto> {
    const include = { ownTenant: { select: { id: true, name: true, slug: true } } } as const;
    let row = await this.admin.platformBillingSettings.findFirst({ include });
    row ??= await this.admin.platformBillingSettings.create({ data: {}, include });
    return this.settingsToDto(row);
  }

  async updateSettings(
    input: UpdatePlatformBillingSettingsInput,
  ): Promise<PlatformBillingSettingsDto> {
    const existing = await this.admin.platformBillingSettings.findFirst();
    const data = {
      ...(input.legalName !== undefined ? { legalName: input.legalName } : {}),
      ...(input.taxId !== undefined ? { taxId: input.taxId } : {}),
      ...(input.address !== undefined ? { address: input.address || null } : {}),
      ...(input.city !== undefined ? { city: input.city || null } : {}),
      ...(input.postalCode !== undefined ? { postalCode: input.postalCode || null } : {}),
      ...(input.country !== undefined ? { country: input.country } : {}),
      ...(input.email !== undefined ? { email: input.email || null } : {}),
      ...(input.taxRate !== undefined ? { taxRate: input.taxRate } : {}),
      ...(input.seriesPrefix !== undefined ? { seriesPrefix: input.seriesPrefix } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.pricesIncludeVat !== undefined ? { pricesIncludeVat: input.pricesIncludeVat } : {}),
    };

    // Negocio propio de la SL (para la exportación de la asesoría), por slug.
    let ownTenantId: string | null | undefined;
    if (input.ownTenantSlug !== undefined) {
      if (input.ownTenantSlug === '') {
        ownTenantId = null;
      } else {
        const t = await this.admin.tenant.findFirst({
          where: { slug: input.ownTenantSlug.toLowerCase(), deletedAt: null },
          select: { id: true, taxId: true },
        });
        if (!t) {
          throw new BadRequestException({
            code: 'own_tenant_not_found',
            message: `No hay ninguna empresa con el identificador «${input.ownTenantSlug}»`,
          });
        }
        // Emite las facturas de suscripción: debe ser la misma sociedad (mismo NIF).
        const issuerTaxId = input.taxId ?? existing?.taxId ?? '';
        if (issuerTaxId && t.taxId && normalizeTaxId(issuerTaxId) !== normalizeTaxId(t.taxId)) {
          throw new BadRequestException({
            code: 'own_tenant_tax_id_mismatch',
            message: `El negocio propio tiene el NIF ${t.taxId} y el emisor ${issuerTaxId}: deben ser la misma sociedad`,
          });
        }
        ownTenantId = t.id;
      }
    }

    // Una factura sin los datos del emisor no es válida: no se puede activar la
    // facturación con ellos incompletos.
    const enabling = input.enabled ?? existing?.enabled ?? false;
    if (enabling) {
      const missing = missingFiscalData({
        name: input.legalName ?? existing?.legalName,
        taxId: input.taxId ?? existing?.taxId,
        address: input.address !== undefined ? input.address : existing?.address,
        city: input.city !== undefined ? input.city : existing?.city,
        postalCode: input.postalCode !== undefined ? input.postalCode : existing?.postalCode,
        country: input.country ?? existing?.country,
      });
      if (missing.length > 0) {
        throw new BadRequestException({
          code: 'platform_billing_incomplete',
          message: `Para emitir facturas faltan datos del emisor: ${missing.join(', ')}`,
          details: { missing },
        });
      }
    }

    const fullData = { ...data, ...(ownTenantId !== undefined ? { ownTenantId } : {}) };
    if (existing) {
      await this.admin.platformBillingSettings.update({
        where: { id: existing.id },
        data: fullData,
      });
    } else {
      await this.admin.platformBillingSettings.create({ data: fullData });
    }
    return this.getSettings();
  }

  // ---- datos de facturación del tenant (destinatario) ----

  async getTenantBillingDetails(tenantId: string): Promise<TenantBillingDetailsDto> {
    const t = await this.admin.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new NotFoundException({ code: 'tenant_not_found', message: 'No encontrado' });
    return {
      legalName: t.billingLegalName,
      taxId: t.taxId,
      address: t.billingAddress,
      city: t.billingCity,
      postalCode: t.billingPostalCode,
      country: t.country,
      billingEmail: t.billingEmail,
      missing: missingFiscalData({
        name: t.billingLegalName,
        taxId: t.taxId,
        address: t.billingAddress,
        city: t.billingCity,
        postalCode: t.billingPostalCode,
        country: t.country,
      }),
    };
  }

  async updateTenantBillingDetails(
    tenantId: string,
    input: TenantBillingDetailsInput,
    actor?: { userId: string; ipAddress?: string | null; userAgent?: string | null },
  ): Promise<TenantBillingDetailsDto> {
    const before = await this.admin.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: {
        billingLegalName: true,
        taxId: true,
        billingAddress: true,
        billingCity: true,
        billingPostalCode: true,
        country: true,
        billingEmail: true,
      },
    });
    // Un NIF que ya estaba guardado no impide cambiar el domicilio o el email.
    const taxIdChanges = normalizeTaxId(before.taxId ?? '') !== normalizeTaxId(input.taxId);
    // El NIF identifica al emisor ante la AEAT (su cadena Veri*Factu): con
    // facturas emitidas desde TrasterOS ya no se puede cambiar.
    if (before.taxId && before.taxId !== input.taxId) {
      const issued = await this.admin.invoice.count({
        where: {
          tenantId,
          ownerId: null,
          kind: 'invoice',
          issuedBy: 'app',
          status: { not: 'draft' },
        },
      });
      if (issued > 0) {
        throw new ConflictException({
          code: 'tax_id_locked',
          message:
            'Ya has emitido facturas con este NIF y no se puede cambiar. Si tu empresa ha cambiado de NIF, escríbenos desde Soporte.',
        });
      }
    }
    await this.admin.$transaction(async (tx) => {
      if (taxIdChanges) {
        await lockTaxId(tx, input.taxId);
        await assertTaxIdFree(this.admin, tenantId, input.taxId);
      }
      await tx.tenant.update({
        where: { id: tenantId },
        data: {
          billingLegalName: input.legalName,
          taxId: input.taxId,
          billingAddress: input.address,
          billingCity: input.city,
          billingPostalCode: input.postalCode,
          country: input.country,
          ...(input.billingEmail !== undefined ? { billingEmail: input.billingEmail || null } : {}),
        },
      });
    });
    if (!taxIdChanges) {
      await warnSharedTaxId(this.admin, { tenantId, kind: 'tax_id', taxId: input.taxId });
    }
    const after: Record<string, string | null> = {
      billingLegalName: input.legalName,
      taxId: input.taxId,
      billingAddress: input.address,
      billingCity: input.city,
      billingPostalCode: input.postalCode,
      country: input.country,
      ...(input.billingEmail !== undefined ? { billingEmail: input.billingEmail || null } : {}),
    };
    const changes: Record<string, { from: string | null; to: string | null }> = {};
    for (const [key, to] of Object.entries(after)) {
      const from = (before as Record<string, string | null>)[key] ?? null;
      if (from !== to) changes[key] = { from, to };
    }
    if (Object.keys(changes).length > 0) {
      await this.admin.auditLog
        .create({
          data: {
            tenantId,
            userId: actor?.userId ?? null,
            action: 'tenant.billing_details_changed',
            entityType: 'Tenant',
            entityId: tenantId,
            changes: changes as Prisma.InputJsonValue,
            ipAddress: actor?.ipAddress ?? null,
            userAgent: actor?.userAgent ?? null,
            impersonationId: impersonationContext.getStore()?.impersonationId ?? null,
          },
        })
        .catch((err: unknown) =>
          this.logger.warn(`[datos fiscales] no se pudo auditar el cambio: ${String(err)}`),
        );
    }
    // Con los datos guardados, los cobros que se quedaron sin factura (p. ej. por
    // falta de NIF con envío real a la AEAT) se facturan ya.
    await this.retryFailedInvoicing({ tenantId, limit: 20 }).catch((err: unknown) =>
      this.logger.warn(`[datos fiscales] reintento de facturas: ${String(err)}`),
    );
    return this.getTenantBillingDetails(tenantId);
  }

  // ---- facturas ----

  async listForTenant(tenantId: string): Promise<PlatformInvoiceDto[]> {
    const rows = await this.admin.platformInvoice.findMany({
      where: { tenantId },
      orderBy: ISSUED_ORDER('desc'),
      include: INVOICE_INCLUDE,
    });
    return rows.map((r) => this.invoiceToDto(r));
  }

  /** Todas las facturas SaaS (cross-tenant) por fecha de emisión, para el export contable. */
  async listAll(from?: string, to?: string): Promise<PlatformInvoiceDto[]> {
    for (const d of [from, to]) {
      if (
        d !== undefined &&
        d !== '' &&
        (!ISO_DAY.test(d) || Number.isNaN(zonedDayStart(d).getTime()))
      ) {
        throw new BadRequestException({
          code: 'invalid_date',
          message: 'Las fechas van en formato AAAA-MM-DD',
        });
      }
    }
    // Días de España: una factura emitida el 1 a las 00:30 es de ese día.
    const issuedAt: { gte?: Date; lt?: Date } = {};
    if (from) issuedAt.gte = zonedDayStart(from);
    if (to) issuedAt.lt = zonedNextDayStart(to);
    const rows = await this.admin.platformInvoice.findMany({
      where: Object.keys(issuedAt).length ? { issuedAt } : {},
      orderBy: ISSUED_ORDER('asc'),
      include: INVOICE_INCLUDE,
    });
    return rows.map((r) => this.invoiceToDto(r));
  }

  /**
   * Export contable (CSV) de las facturas SaaS emitidas en un año (por
   * `issuedAt`), para la asesoría. Cabecera + filas separadas por `;` con BOM
   * UTF-8 (Excel es-ES), fechas dd/mm/aaaa y coma decimal. Las columnas «neto»
   * siguen la regla común: una sustitutiva solo suma su diferencia con la
   * sustituida (cero con los mismos importes).
   */
  async exportCsvForYear(year: number): Promise<string> {
    const start = zonedDayStart(`${year}-01-01`);
    const end = zonedDayStart(`${year + 1}-01-01`);
    const rows = await this.admin.platformInvoice.findMany({
      where: { issuedAt: { gte: start, lt: end } },
      orderBy: [{ issuedAt: 'asc' }, { createdAt: 'asc' }, { number: 'asc' }],
      include: {
        rectifiesInvoice: {
          select: { fullNumber: true, baseAmount: true, taxAmount: true, total: true },
        },
      },
    });
    const header = [
      'Nº factura',
      'Tipo',
      'Rectifica a',
      'Fecha emisión',
      'Concepto',
      'Tenant',
      'NIF',
      'Base imponible',
      'IVA',
      'Total',
      'Base neta',
      'IVA neto',
      'Total neto',
      'Estado',
    ];
    const lines = [header.map(csvCell).join(';')];
    for (const r of rows) {
      const concepto = r.concept ?? (r.planName ? `Suscripción ${r.planName}` : '');
      const net = platformInvoiceNet({
        baseAmount: Number(r.baseAmount),
        taxAmount: Number(r.taxAmount),
        total: Number(r.total),
        correctionMethod: r.correctionMethod,
        rectifies: r.rectifiesInvoice
          ? {
              baseAmount: Number(r.rectifiesInvoice.baseAmount),
              taxAmount: Number(r.rectifiesInvoice.taxAmount),
              total: Number(r.rectifiesInvoice.total),
            }
          : null,
      });
      lines.push(
        [
          csvCell(r.fullNumber),
          csvCell(platformInvoiceTypeLabel(r)),
          csvCell(r.rectifiesInvoice?.fullNumber ?? ''),
          csvCell(madridDate(r.issuedAt)),
          csvCell(concepto),
          csvCell(r.tenantName),
          csvCell(r.tenantTaxId ?? ''),
          csvAmount(Number(r.baseAmount)),
          csvAmount(Number(r.taxAmount)),
          csvAmount(Number(r.total)),
          csvAmount(net.base),
          csvAmount(net.tax),
          csvAmount(net.total),
          csvCell(platformInvoiceStatusLabel(r.status)),
        ].join(';'),
      );
    }
    // BOM (U+FEFF) para que Excel detecte UTF-8; se escribe con charCode (no
    // literal) por el lint `no-irregular-whitespace`.
    return String.fromCharCode(0xfeff) + lines.join('\r\n');
  }

  /**
   * Emite la factura de un pago (idempotente por `payment_id`). Si falla, el
   * motivo queda en el cobro («Cobros sin factura» de la página) y se avisa al
   * super admin; la tarea de reparación lo reintenta.
   */
  async issueForPayment(paymentId: string): Promise<PlatformInvoiceDto> {
    try {
      const before = await this.admin.platformInvoice.findUnique({
        where: { paymentId },
        select: { id: true },
      });
      const dto = await this.issueForPaymentInner(paymentId);
      await this.clearInvoicingFailure(paymentId);
      // Un cobro devuelto (en todo o en parte) antes de facturarse: la factura
      // es del cobro, en su fecha, y la devolución va en su abono. Con la regla
      // del neto, un cobro devuelto entero suma cero.
      if (!before) {
        const refunded = await this.refundedBeforeInvoice(paymentId);
        if (refunded > 0) {
          await this.creditForPayment(paymentId, refunded, 'Devolución del cobro');
          const after = await this.admin.platformInvoice.findUnique({
            where: { paymentId },
            include: INVOICE_INCLUDE,
          });
          if (after) return this.invoiceToDto(after);
        }
      }
      return dto;
    } catch (err) {
      await this.recordInvoicingFailure(paymentId, err);
      throw err;
    }
  }

  private async issueForPaymentInner(paymentId: string): Promise<PlatformInvoiceDto> {
    const existing = await this.admin.platformInvoice.findUnique({
      where: { paymentId },
      include: INVOICE_INCLUDE,
    });
    if (existing) return this.invoiceToDto(existing);

    const payment = await this.admin.tenantSubscriptionPayment.findUnique({
      where: { id: paymentId },
      include: { tenant: true },
    });
    if (!payment) {
      throw new NotFoundException({ code: 'payment_not_found', message: 'Pago no encontrado' });
    }
    // Se factura lo cobrado, también si después se devolvió (la devolución va
    // en su abono). Un pago fallido, pendiente o anulado no se factura.
    if (!INVOICEABLE_PAYMENT_STATUSES.includes(payment.status)) {
      throw new BadRequestException({
        code: 'payment_not_paid',
        message: 'Solo se factura un pago cobrado',
      });
    }
    // Un cobro de 0 € (cupón del 100 %) no es una operación que facturar.
    if (Number(payment.amount) <= 0) {
      throw new BadRequestException({
        code: 'payment_zero_amount',
        message: 'Un cobro de 0 € no lleva factura',
      });
    }
    const settings = await this.getSettings();
    if (!settings.enabled) {
      throw new BadRequestException({
        code: 'platform_billing_disabled',
        message: 'Activa la facturación del SaaS y completa los datos del emisor',
      });
    }

    const total = Number(payment.amount);
    const taxRate = settings.taxRate;
    // Base e IVA del total cobrado, en céntimos: total = base + IVA siempre.
    const split = splitGrossCents(Math.round(total * 100), taxRate);
    let base = split.baseCents / 100;
    let taxAmount = split.taxCents / 100;
    // La serie va por el AÑO DE EMISIÓN de la factura (ahora), no por la fecha
    // del pago: un pago manual con `paidAt` retroactivo no debe numerarse en la
    // serie de un año anterior (rompería la secuencia y la coherencia fiscal).
    const series = String(todayInTimezone('Europe/Madrid').getUTCFullYear());
    const tenant = payment.tenant;
    // Destinatario: razón social y domicilio fiscal del tenant (si los tiene).
    const recipientName = tenant.billingLegalName?.trim() || tenant.name;
    const recipientAddress = formatAddress(
      tenant.billingAddress,
      tenant.billingPostalCode,
      tenant.billingCity,
      tenant.country,
    );
    const recipientMissing = missingFiscalData({
      name: recipientName,
      taxId: tenant.taxId,
      address: tenant.billingAddress,
      city: tenant.billingCity,
      postalCode: tenant.billingPostalCode,
      country: tenant.country,
    });
    // Concepto legal (la descripción del pago es una nota interna y no va a la factura).
    const concept = platformSubscriptionConcept(payment);
    // Desglose por líneas. Se calcula ANTES de la tx (puede consultar Stripe).
    const lines = await this.buildLines(payment, taxRate, { total, base, taxAmount }, concept);
    if (lines.length > 1) {
      // Con desglose, la base de la cabecera es la suma de las líneas.
      base = round2(lines.reduce((s, l) => s + l.baseAmount, 0));
      taxAmount = round2(total - base);
    }

    // Con «negocio propio», la factura de suscripción es una factura normal de
    // ese tenant (mismo NIF, misma cadena Veri*Factu y mismo modo de emisión).
    if (settings.ownTenant) {
      return this.issueViaOwnTenant({
        ownTenantId: settings.ownTenant.id,
        payment,
        settings,
        lines,
        concept,
        recipient: { name: recipientName, address: recipientAddress, missing: recipientMissing },
      });
    }
    // Sin él, la numeración propia no se registra en Veri*Factu: solo vale en
    // pruebas (en envío real a la AEAT hace falta el negocio propio).
    if (this.aeatRealMode) {
      throw new BadRequestException({
        code: 'own_tenant_required',
        message:
          'Indica en Facturación del SaaS el negocio propio que emite las facturas de suscripción (las registra en Veri*Factu)',
      });
    }

    // Numeración secuencial atómica por serie (año) + creación de la factura +
    // líneas. El bloqueo por serie serializa dos emisiones a la vez (antes las
    // dos leían el mismo último número y la segunda fallaba por el único:
    // el cobro quedaba sin factura).
    let created;
    try {
      created = await this.admin.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform_invoice:${series}`}))`;
        const last = await tx.platformInvoice.findFirst({
          where: { series },
          orderBy: { number: 'desc' },
          select: { number: true },
        });
        const number = (last?.number ?? 0) + 1;
        const fullNumber = `${settings.seriesPrefix}-${series}-${String(number).padStart(4, '0')}`;
        const invoice = await tx.platformInvoice.create({
          data: {
            series,
            number,
            fullNumber,
            tenantId: tenant.id,
            tenantName: recipientName,
            tenantTaxId: tenant.taxId,
            tenantEmail: tenant.billingEmail,
            tenantAddress: recipientAddress,
            planSlug: payment.planSlug,
            planName: payment.planName,
            concept,
            periodStart: payment.periodStart,
            periodEnd: payment.periodEnd,
            baseAmount: base,
            taxRate,
            taxAmount,
            total,
            currency: payment.currency,
            paymentId: payment.id,
          },
        });
        if (lines.length > 0) {
          await tx.platformInvoiceLine.createMany({
            data: lines.map((l) => ({ ...l, platformInvoiceId: invoice.id })),
          });
        }
        return invoice;
      });
    } catch (err) {
      // El mismo pago facturado a la vez por otro proceso (webhook + pago
      // manual, dos réplicas): se devuelve la que ya existe.
      if (isUniqueViolation(err)) {
        const dup = await this.admin.platformInvoice.findUnique({
          where: { paymentId },
          include: INVOICE_INCLUDE,
        });
        if (dup) return this.invoiceToDto(dup);
      }
      throw err;
    }

    // PDF (best-effort: si falla, la factura queda sin PDF y la tarea de
    // reparación —o «Generar PDF»— lo vuelve a intentar).
    try {
      const key = await this.renderPdf(created.id, settings, { ...created, lines });
      await this.admin.platformInvoice.update({ where: { id: created.id }, data: { pdfUrl: key } });
      created.pdfUrl = key;
    } catch (err) {
      this.logger.warn(`PDF factura ${created.fullNumber} falló: ${(err as Error).message}`);
    }

    // El cobro ya se hizo: la factura se emite igualmente, pero se avisa al
    // super admin para que pida los datos al tenant y la rectifique.
    if (recipientMissing.length > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_invoice.incomplete_recipient',
            title: `Factura ${created.fullNumber} sin datos del cliente`,
            body: `${tenant.name} no tiene completos sus datos de facturación (${recipientMissing.join(', ')}). Pídeselos y, cuando los tenga, rectifica esta factura por sustitución desde su ficha.`,
            link: `/admin/tenants/${tenant.id}`,
          },
        })
        .catch(() => undefined);
    }

    // Copia contable en Holded (best-effort; no-op si no está activa).
    await this.holded.pushBestEffort(created.id);

    // Email best-effort al tenant.
    await this.sendEmail(created, settings).catch((err) =>
      this.logger.warn(`Email factura ${created.fullNumber} falló: ${(err as Error).message}`),
    );

    const finalRow = await this.admin.platformInvoice.findUnique({
      where: { id: created.id },
      include: INVOICE_INCLUDE,
    });
    return this.invoiceToDto(finalRow ?? created);
  }

  /**
   * Factura de suscripción emitida por el tenant propio: crea (o retoma) su
   * factura normal y guarda aquí la copia que ven el tenant y el admin.
   */
  private async issueViaOwnTenant(args: {
    ownTenantId: string;
    payment: {
      id: string;
      provider: string;
      amount: unknown;
      paidAt: Date | null;
      periodStart: Date | null;
      periodEnd: Date | null;
      planSlug: string | null;
      planName: string | null;
      currency: string;
      tenant: { id: string; name: string; taxId: string | null; billingEmail: string | null };
    };
    settings: PlatformBillingSettingsDto;
    lines: LineData[];
    concept: string;
    recipient: { name: string; address: string | null; missing: string[] };
  }): Promise<PlatformInvoiceDto> {
    const { payment, settings, lines } = args;
    const periodText =
      payment.periodStart && payment.periodEnd
        ? `, del ${madridDate(payment.periodStart)} al ${madridDate(payment.periodEnd)}`
        : '';
    const issued = await this.ownTenant.issue({
      ownTenantId: args.ownTenantId,
      payment: {
        id: payment.id,
        provider: payment.provider,
        paidAt: payment.paidAt,
        periodStart: payment.periodStart,
        periodEnd: payment.periodEnd,
        tenantId: payment.tenant.id,
      },
      // Lo cobrado manda: la factura real sale por ese total, al céntimo.
      grossTotal: Number(payment.amount),
      // Descripción de la operación (Veri*Factu) y nota de la factura.
      notes: `${args.concept}${periodText}.`,
      lines: lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        baseAmount: l.baseAmount,
        taxRate: l.taxRate,
      })),
    });
    let created;
    try {
      created = await this.admin.platformInvoice.create({
        data: {
          series: 'own',
          number: 0,
          fullNumber: issued.invoiceNumber,
          invoiceId: issued.invoiceId,
          tenantId: payment.tenant.id,
          tenantName: args.recipient.name,
          tenantTaxId: payment.tenant.taxId,
          tenantEmail: payment.tenant.billingEmail,
          tenantAddress: args.recipient.address,
          planSlug: payment.planSlug,
          planName: payment.planName,
          concept: args.concept,
          periodStart: payment.periodStart,
          periodEnd: payment.periodEnd,
          baseAmount: issued.subtotal,
          taxRate: settings.taxRate,
          taxAmount: issued.taxAmount,
          total: issued.total,
          currency: payment.currency,
          paymentId: payment.id,
          issuedAt: issued.issueDate,
          pdfUrl: issued.pdfKey,
          lines: { create: lines },
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const dup = await this.admin.platformInvoice.findUnique({
          where: { paymentId: payment.id },
          include: INVOICE_INCLUDE,
        });
        if (dup) return this.invoiceToDto(dup);
      }
      throw err;
    }
    if (args.recipient.missing.length > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_invoice.incomplete_recipient',
            title: `Factura ${created.fullNumber} sin datos del cliente`,
            body: `${payment.tenant.name} no tiene completos sus datos de facturación (${args.recipient.missing.join(', ')}). Pídeselos y, cuando los tenga, corrige la factura con «Corregir datos» en Facturas emitidas.`,
            link: `/admin/tenants/${payment.tenant.id}`,
          },
        })
        .catch(() => undefined);
    }
    await this.sendEmail(created, settings).catch((err) =>
      this.logger.warn(`Email factura ${created.fullNumber} falló: ${(err as Error).message}`),
    );
    const finalRow = await this.admin.platformInvoice.findUniqueOrThrow({
      where: { id: created.id },
      include: INVOICE_INCLUDE,
    });
    return this.invoiceToDto(finalRow);
  }

  /**
   * Construye el desglose por líneas de la factura de un pago:
   * - Pago de Stripe con factura (`in_…`): las líneas reales de la factura de
   *   Stripe (plan + extras + proraciones) con su descuento, cuadradas al
   *   céntimo con lo cobrado; si no cuadran, una sola línea.
   * - Resto (pago manual, remesa, Redsys, cobro de un extra): una sola línea con
   *   el concepto legal.
   */
  private async buildLines(
    payment: {
      tenantId: string;
      provider: string;
      externalId: string | null;
      description: string | null;
      extendedPeriod: boolean;
      periodStart: Date | null;
      periodEnd: Date | null;
      discount: Prisma.Decimal | null;
    },
    taxRate: number,
    header: { total: number; base: number; taxAmount: number },
    concept: string,
  ): Promise<LineData[]> {
    if (
      payment.provider === 'stripe' &&
      payment.externalId?.startsWith('in_') &&
      this.stripeGateway.isConfigured()
    ) {
      try {
        // Sin `expand`: con la API actual el Price va en `pricing.price_details.price`.
        const invoice = await this.stripe.invoices.retrieve(payment.externalId);
        const stripeLines = invoice.lines?.data ?? [];
        if (stripeLines.length > 0 && !invoice.lines?.has_more) {
          const [plans, addons] = await Promise.all([
            this.admin.subscriptionPlan.findMany({
              where: {
                OR: [{ stripePriceId: { not: null } }, { stripePriceIdYearly: { not: null } }],
              },
              select: { stripePriceId: true, stripePriceIdYearly: true, name: true },
            }),
            this.admin.subscriptionAddon.findMany({
              where: { OR: [{ stripePriceId: { not: null } }, { stripeProductId: { not: null } }] },
              select: { stripePriceId: true, stripeProductId: true, name: true },
            }),
          ]);
          const planByPrice = new Map<string, string>();
          for (const p of plans) {
            if (p.stripePriceId) planByPrice.set(p.stripePriceId, p.name);
            if (p.stripePriceIdYearly) planByPrice.set(p.stripePriceIdYearly, p.name);
          }
          const addonByPrice = new Map(
            addons.flatMap((a) => (a.stripePriceId ? [[a.stripePriceId, a.name] as const] : [])),
          );
          const addonByProduct = new Map(
            addons.flatMap((a) =>
              a.stripeProductId ? [[a.stripeProductId, a.name] as const] : [],
            ),
          );
          const built = buildStripeInvoiceLines({
            lines: stripeLines as unknown as Parameters<typeof buildStripeInvoiceLines>[0]['lines'],
            invoiceTotalCents: Math.round(header.total * 100),
            totalExcludingTaxCents:
              (invoice as { total_excluding_tax?: number | null }).total_excluding_tax ?? null,
            taxRate,
            planByPrice,
            addonByPrice,
            addonByProduct,
            fallbackDescription: concept,
          });
          if (built) return built;
          this.logger.warn(
            `Las líneas de la factura Stripe ${payment.externalId} no cuadran con lo cobrado: va en una línea`,
          );
        }
      } catch (err) {
        this.logger.warn(
          `No se pudieron leer las líneas de la factura Stripe ${payment.externalId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // Cuota pagada a mano, por remesa SEPA o con la tarjeta (Redsys): la cuota
    // lleva el plan y lo que va en su cargo (trasteros de más; en SEPA y Redsys,
    // los extras). Se desglosa si lo cobrado cuadra con esas líneas.
    if (payment.extendedPeriod && !isAddonPaymentDescription(payment.description)) {
      const built = await this.chargeLines(payment, taxRate, header.total, concept).catch(
        (err: unknown) => {
          this.logger.warn(`No se pudo desglosar el cobro: ${String(err)}`);
          return null;
        },
      );
      if (built) return built;
    }

    return [
      {
        kind: isAddonPaymentDescription(payment.description) ? 'addon' : 'plan',
        description: concept,
        quantity: 1,
        unitAmount: header.base,
        baseAmount: header.base,
        taxRate,
        taxAmount: header.taxAmount,
        total: header.total,
        position: 0,
      },
    ];
  }

  /**
   * Líneas de una cuota cobrada fuera de Stripe, con lo que lleva su cargo hoy
   * (plan, trasteros de más y, en SEPA y Redsys, los extras) por las cuotas que
   * cubre el cobro, menos su descuento. Null si no cuadra al céntimo con lo
   * cobrado (un pago a cuenta, otro precio): entonces va en una sola línea.
   */
  private async chargeLines(
    payment: {
      tenantId: string;
      periodStart: Date | null;
      periodEnd: Date | null;
      discount: Prisma.Decimal | null;
    },
    taxRate: number,
    totalCharged: number,
    concept: string,
  ): Promise<LineData[] | null> {
    const due = await subscriptionDueOf(this.admin, payment.tenantId);
    if (!due || due.periodLines.length < 2) return null; // solo el plan: una línea
    if (!payment.periodStart || !payment.periodEnd) return null;
    const months = monthsBetween(payment.periodStart, payment.periodEnd);
    if (months <= 0 || months % due.periodMonths !== 0) return null;
    const periods = months / due.periodMonths;
    const discountCents = Math.round(Number(payment.discount ?? 0) * 100);
    const grossCents = due.periodLines.map((l) => Math.round(l.amount * 100) * periods);
    const expected = grossCents.reduce((a, b) => a + b, 0) - discountCents;
    if (Math.abs(expected - Math.round(totalCharged * 100)) > 1) return null;

    // El descuento (cupón) va en la línea del plan: la factura del negocio
    // propio no admite líneas en negativo.
    grossCents[0] = grossCents[0]! - discountCents;
    if (grossCents[0] <= 0) return null;
    const lines: LineData[] = due.periodLines.map((l, i) => {
      const isPlanItself = i === 0;
      // El céntimo que pueda faltar o sobrar va a la línea del plan.
      const gross = grossCents[i]! + (isPlanItself ? Math.round(totalCharged * 100) - expected : 0);
      const { baseCents, taxCents } = splitGrossCents(gross, taxRate);
      const quantity = isPlanItself ? periods : Math.max(1, (l.quantity ?? 1) * periods);
      const discountNote =
        isPlanItself && discountCents > 0
          ? ` (descuento de ${(discountCents / 100).toFixed(2).replace('.', ',')} €)`
          : '';
      return {
        kind: l.kind ?? (isPlanItself ? 'plan' : 'addon'),
        description: isPlanItself
          ? `${concept}${due.periodMonths > 1 ? ' (anual)' : ''}${discountNote}`
          : (l.name ?? l.label),
        quantity,
        unitAmount: round2(baseCents / 100 / quantity),
        baseAmount: baseCents / 100,
        taxRate,
        taxAmount: taxCents / 100,
        total: gross / 100,
        position: i,
      };
    });
    return lines;
  }

  /** Para el hook automático: no lanza (best-effort). */
  async issueForPaymentBestEffort(paymentId: string): Promise<void> {
    try {
      const settings = await this.admin.platformBillingSettings.findFirst();
      if (!settings?.enabled) return; // facturación desactivada
      await this.issueForPayment(paymentId);
    } catch (err) {
      this.logger.warn(`Auto-factura del pago ${paymentId} falló: ${errorInfo(err).message}`);
    }
  }

  /** Anota en el cobro por qué no se pudo facturar y avisa (una vez por motivo). */
  private async recordInvoicingFailure(paymentId: string, err: unknown): Promise<void> {
    const { code, message } = errorInfo(err);
    if (code && NOT_A_FAILURE.has(code)) return;
    try {
      const payment = await this.admin.tenantSubscriptionPayment.findUnique({
        where: { id: paymentId },
        select: {
          invoicingError: true,
          amount: true,
          tenantId: true,
          tenant: { select: { name: true } },
          invoice: { select: { id: true } },
        },
      });
      if (!payment || payment.invoice) return;
      await this.admin.tenantSubscriptionPayment.update({
        where: { id: paymentId },
        data: { invoicingError: message.slice(0, 500), invoicingFailedAt: new Date() },
      });
      if (payment.invoicingError === message.slice(0, 500)) return; // ya avisado
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_invoice.not_issued',
            title: `Cobro de ${payment.tenant.name} sin factura`,
            body: `No se pudo emitir la factura del cobro de ${eur(Number(payment.amount))}: ${message}. Se reintenta sola; también puedes emitirla desde Facturas emitidas.`,
            link: '/admin/platform-invoices',
          },
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.warn(`No se pudo anotar el fallo de facturación de ${paymentId}: ${String(e)}`);
    }
  }

  private async clearInvoicingFailure(paymentId: string): Promise<void> {
    await this.admin.tenantSubscriptionPayment
      .updateMany({
        where: { id: paymentId, invoicingFailedAt: { not: null } },
        data: { invoicingError: null, invoicingFailedAt: null },
      })
      .catch(() => undefined);
  }

  /**
   * Reintenta los cobros sin factura que fallaron (de un tenant, al completar
   * sus datos fiscales, o todos en la tarea de reparación). Devuelve cuántas
   * facturas se emitieron.
   */
  async retryFailedInvoicing(opts: { tenantId?: string; limit?: number } = {}): Promise<number> {
    const settings = await this.admin.platformBillingSettings.findFirst();
    if (!settings?.enabled) return 0;
    const rows = await this.admin.tenantSubscriptionPayment.findMany({
      where: {
        status: { in: [...INVOICEABLE_PAYMENT_STATUSES] },
        invoicingFailedAt: { not: null },
        invoice: null,
        ...(opts.tenantId ? { tenantId: opts.tenantId } : {}),
      },
      select: { id: true },
      orderBy: { invoicingFailedAt: 'asc' },
      take: opts.limit ?? 50,
    });
    let issued = 0;
    for (const r of rows) {
      try {
        await this.issueForPayment(r.id);
        issued += 1;
      } catch {
        // El motivo queda anotado en el cobro.
      }
    }
    return issued;
  }

  /**
   * Dinero devuelto de un cobro de suscripción (reembolso, contracargo perdido,
   * adeudo SEPA devuelto, pago anulado): su factura recibe la rectificativa de
   * abono. No lanza: si el abono falla, queda como «abono pendiente» en la
   * factura (con aviso al super admin) y se reintenta. Con la factura ya
   * sustituida, el abono va a la sustitutiva (es la que vale).
   */
  async creditForPayment(paymentId: string, amount: number, reason: string): Promise<void> {
    if (amount <= 0) return;
    const pinv = await this.admin.platformInvoice.findUnique({
      where: { paymentId },
      select: { id: true },
    });
    if (!pinv) return; // sin factura emitida no hay nada que abonar
    try {
      await this.applyCredit(pinv.id, amount, reason);
    } catch (err) {
      await this.recordPendingCredit(pinv.id, amount, reason, err);
    }
  }

  /**
   * Lo devuelto de un cobro que aún no está abonado en su factura (la que vale):
   * la devolución que llegó antes de que hubiera factura.
   */
  private async refundedBeforeInvoice(paymentId: string): Promise<number> {
    const [payment, pinv] = await Promise.all([
      this.admin.tenantSubscriptionPayment.findUnique({
        where: { id: paymentId },
        select: { refundedAmount: true },
      }),
      this.admin.platformInvoice.findUnique({ where: { paymentId }, select: { id: true } }),
    ]);
    const refunded = Number(payment?.refundedAmount ?? 0);
    if (!pinv || refunded <= 0) return 0;
    const target = await this.currentInvoiceOf(pinv.id);
    if (target.invoiceId) {
      const real = await this.admin.invoice.findUnique({
        where: { id: target.invoiceId },
        select: { amountRefunded: true },
      });
      return round2(Math.max(0, refunded - Number(real?.amountRefunded ?? 0)));
    }
    const credited = target.rectifications
      .filter((r) => r.correctionMethod === 'differences')
      .reduce((acc, r) => acc - Number(r.total), 0);
    return round2(Math.max(0, refunded - credited));
  }

  /** La factura que vale de un cobro: la sustitutiva si se sustituyó (en cadena). */
  private async currentInvoiceOf(invoiceId: string) {
    let inv = await this.admin.platformInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: INVOICE_INCLUDE,
    });
    for (let i = 0; i < 5; i += 1) {
      const sub = inv.rectifications.find((r) => r.correctionMethod === 'substitution');
      if (!sub) break;
      inv = await this.admin.platformInvoice.findUniqueOrThrow({
        where: { id: sub.id },
        include: INVOICE_INCLUDE,
      });
    }
    return inv;
  }

  /** Abona `amount` (como mucho lo que quede) a la factura que vale del cobro. */
  private async applyCredit(invoiceId: string, amount: number, reason: string): Promise<void> {
    let target = await this.currentInvoiceOf(invoiceId);
    if (target.invoiceId) {
      // Emitida por el negocio propio: reembolso de su factura (abono automático
      // que se copia aquí solo). Como mucho lo cobrado y aún no devuelto.
      const readReal = (id: string) =>
        this.admin.invoice.findUniqueOrThrow({
          where: { id },
          select: { tenantId: true, status: true, amountPaid: true, amountRefunded: true },
        });
      let real = await readReal(target.invoiceId);
      if (real.status === 'rectified') {
        // Sustituida allí y aún sin copiar aquí: el cobro está en la sustitutiva.
        await this.copyPendingSubstitute(target.invoiceId);
        target = await this.currentInvoiceOf(invoiceId);
        real = await readReal(target.invoiceId!);
      }
      const refundable = round2(Number(real.amountPaid) - Number(real.amountRefunded ?? 0));
      const amt = round2(Math.min(amount, refundable));
      if (amt <= 0) return;
      await this.ownTenant.refund({
        ownTenantId: real.tenantId,
        invoiceId: target.invoiceId!,
        amount: amt,
        reason,
      });
      return;
    }
    if (target.status === 'cancelled') return;
    const credited = target.rectifications
      .filter((r) => r.correctionMethod === 'differences')
      .reduce((acc, r) => acc - Number(r.total), 0);
    const remaining = round2(Number(target.total) - credited);
    const amt = round2(Math.min(amount, remaining));
    if (amt <= 0) return;
    await this.rectify(target.id, {
      method: 'differences',
      rectificationType: 'R4',
      reason,
      amount: amt,
    });
  }

  /** Anota un abono que no se pudo emitir y avisa al super admin. */
  private async recordPendingCredit(
    invoiceId: string,
    amount: number,
    reason: string,
    err: unknown,
  ): Promise<void> {
    const { message } = errorInfo(err);
    this.logger.warn(`Abono de ${amount} € pendiente en la factura ${invoiceId}: ${message}`);
    try {
      const row = await this.admin.platformInvoice.update({
        where: { id: invoiceId },
        data: {
          creditPendingAmount: { increment: round2(amount) },
          creditPendingReason: reason.slice(0, 500),
          creditError: message.slice(0, 500),
          creditFailedAt: new Date(),
        },
        select: { fullNumber: true, tenantName: true },
      });
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'platform_invoice.credit_pending',
            title: `Abono pendiente en la factura ${row.fullNumber}`,
            body: `Se devolvieron ${eur(amount)} a ${row.tenantName} pero no se pudo emitir el abono: ${message}. Reinténtalo desde Facturas emitidas.`,
            link: '/admin/platform-invoices',
          },
        })
        .catch(() => undefined);
    } catch (e) {
      this.logger.error(`No se pudo anotar el abono pendiente de ${invoiceId}: ${String(e)}`);
    }
  }

  /** Reintenta el abono pendiente de una factura («Reintentar» de la página). */
  async retryPendingCredit(invoiceId: string): Promise<PlatformInvoiceDto> {
    const inv = await this.admin.platformInvoice.findUnique({
      where: { id: invoiceId },
      select: { creditPendingAmount: true, creditPendingReason: true },
    });
    if (!inv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    const amount = Number(inv.creditPendingAmount);
    if (amount <= 0) {
      throw new BadRequestException({
        code: 'no_pending_credit',
        message: 'Esta factura no tiene ningún abono pendiente',
      });
    }
    // Reserva: dos reintentos a la vez no abonan dos veces.
    const claimed = await this.admin.platformInvoice.updateMany({
      where: { id: invoiceId, creditPendingAmount: inv.creditPendingAmount },
      data: { creditPendingAmount: 0 },
    });
    if (claimed.count === 0) {
      throw new ConflictException({
        code: 'credit_in_progress',
        message: 'El abono se está reintentando',
      });
    }
    const reason = inv.creditPendingReason ?? 'Devolución del cobro';
    try {
      await this.applyCredit(invoiceId, amount, reason);
      await this.admin.platformInvoice.update({
        where: { id: invoiceId },
        data: { creditPendingReason: null, creditError: null, creditFailedAt: null },
      });
    } catch (err) {
      const { message } = errorInfo(err);
      await this.admin.platformInvoice.update({
        where: { id: invoiceId },
        data: {
          creditPendingAmount: { increment: amount },
          creditError: message.slice(0, 500),
          creditFailedAt: new Date(),
        },
      });
      throw new BadRequestException({ code: 'credit_failed', message });
    }
    const row = await this.admin.platformInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
      include: INVOICE_INCLUDE,
    });
    return this.invoiceToDto(row);
  }

  /**
   * Rectificativa emitida por el negocio propio sobre una factura de
   * suscripción: se copia aquí para que la vean el tenant y el admin.
   */
  @OnEvent(DOMAIN_EVENTS.invoice_issued, { async: true, promisify: true })
  async onOwnTenantInvoiceIssued(p: DomainEventPayload): Promise<void> {
    try {
      await this.mirrorOwnTenantRectification(p.tenantId, p.entityId);
    } catch (err) {
      this.logger.warn(
        `Rectificativa ${p.entityId} sin copiar a suscripciones: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async mirrorOwnTenantRectification(tenantId: string, invoiceId: string): Promise<void> {
    const rect = await this.admin.invoice.findFirst({
      where: { id: invoiceId, tenantId, rectifiesInvoiceId: { not: null } },
      select: {
        id: true,
        invoiceNumber: true,
        invoiceType: true,
        issueDate: true,
        subtotal: true,
        taxAmount: true,
        total: true,
        rectifiesInvoiceId: true,
        rectificationReason: true,
        correctionMethod: true,
        customerNameSnapshot: true,
        customerTaxIdSnapshot: true,
        customerAddressSnapshot: true,
        recipientSnapshot: true,
      },
    });
    if (!rect?.rectifiesInvoiceId) return;
    const original = await this.admin.platformInvoice.findUnique({
      where: { invoiceId: rect.rectifiesInvoiceId },
      include: { tenant: { select: { billingEmail: true } } },
    });
    if (!original) return; // no es una factura de suscripción
    const already = await this.admin.platformInvoice.findUnique({ where: { invoiceId: rect.id } });
    if (already) return;
    const substitution = rect.correctionMethod === 'by_substitution';
    const total = Number(rect.total);
    const pdfKey = await this.ownTenant.pdfKeyFor(tenantId, rect.id);
    let created;
    try {
      // La copia y el estado de la original, juntos: a medias contaría dos veces.
      created = await this.admin.$transaction(async (tx) => {
        const copy = await tx.platformInvoice.create({
          data: {
            series: 'own',
            number: 0,
            fullNumber: rect.invoiceNumber,
            invoiceId: rect.id,
            tenantId: original.tenantId,
            // El cliente que dice la factura real (en una sustitutiva, el corregido).
            ...(recipientOf(rect) ?? {
              tenantName: original.tenantName,
              tenantTaxId: original.tenantTaxId,
              tenantAddress: original.tenantAddress,
            }),
            tenantEmail: original.tenant.billingEmail ?? original.tenantEmail,
            planSlug: original.planSlug,
            planName: original.planName,
            concept: original.concept,
            periodStart: original.periodStart,
            periodEnd: original.periodEnd,
            baseAmount: Number(rect.subtotal),
            taxRate: original.taxRate,
            taxAmount: Number(rect.taxAmount),
            total,
            currency: original.currency,
            issuedAt: rect.issueDate ?? new Date(),
            invoiceType: rect.invoiceType,
            rectifiesInvoiceId: original.id,
            rectificationReason: rect.rectificationReason,
            correctionMethod: substitution ? 'substitution' : 'differences',
            pdfUrl: pdfKey,
            lines: {
              create: [
                {
                  kind: 'adjustment',
                  description: rect.rectificationReason ?? 'Rectificación',
                  quantity: 1,
                  unitAmount: Number(rect.subtotal),
                  baseAmount: Number(rect.subtotal),
                  taxRate: original.taxRate,
                  taxAmount: Number(rect.taxAmount),
                  total,
                  position: 0,
                },
              ],
            },
          },
        });
        // La original queda sustituida, o anulada si el abono la cubre entera.
        const credited = await tx.platformInvoice.aggregate({
          where: { rectifiesInvoiceId: original.id, correctionMethod: 'differences' },
          _sum: { total: true },
        });
        const fullyCredited =
          !substitution && -Number(credited._sum.total ?? 0) >= Number(original.total) - 0.005;
        // Una sustituida sigue «Sustituida» aunque después se abone (no se pisa).
        if (substitution || fullyCredited) {
          await tx.platformInvoice.updateMany({
            where: { id: original.id, status: 'issued' },
            data: { status: substitution ? 'rectified' : 'cancelled' },
          });
        }
        return copy;
      });
    } catch (err) {
      // Copiada a la vez por el aviso de emisión y por «Corregir datos».
      if (isUniqueViolation(err)) return;
      throw err;
    }
    const settings = await this.getSettings();
    await this.sendEmail(created, settings).catch(() => undefined);
  }

  /**
   * Copia la sustitutiva ya emitida de una factura del negocio propio si un
   * corte la dejó sin copiar. Devuelve su id, o null si no falta ninguna.
   */
  private async copyPendingSubstitute(ownInvoiceId: string): Promise<string | null> {
    const sub = await this.admin.invoice.findFirst({
      where: {
        rectifiesInvoiceId: ownInvoiceId,
        correctionMethod: 'by_substitution',
        ...ISSUED_WITHOUT_COPY,
      },
      select: { id: true, tenantId: true },
    });
    if (!sub) return null;
    await this.mirrorOwnTenantRectification(sub.tenantId, sub.id);
    return sub.id;
  }

  /**
   * Remata lo que un corte dejó a medias en las facturas del negocio propio
   * (tarea de reparación): copia las rectificativas emitidas que no llegaron a
   * verse aquí —si no se puede, avisa una vez al super admin— y retira los
   * borradores de sustitutivas que no llegaron a emitirse.
   */
  async repairOwnTenantRectifications(): Promise<number> {
    await this.ownTenant.discardStaleSubstitutes({ olderThanMs: 15 * 60_000 });
    let copied = 0;
    await sweep(
      {
        logger: this.logger,
        task: 'rectificativas por copiar',
        maxMs: 20 * 60_000,
        page: (after, take) =>
          this.admin.invoice.findMany({
            where: {
              ...afterId(after),
              rectifiesInvoice: { platformInvoice: { isNot: null } },
              ...ISSUED_WITHOUT_COPY,
            },
            select: { id: true, tenantId: true, invoiceNumber: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (r) => {
        try {
          await this.mirrorOwnTenantRectification(r.tenantId, r.id);
          copied += 1;
        } catch (err) {
          this.logger.error(
            `Rectificativa ${r.invoiceNumber} sin copiar: ${errorInfo(err).message}`,
          );
          const type = 'platform_invoice.copy_failed';
          const title = `Rectificativa ${r.invoiceNumber} sin copiar`;
          if ((await this.admin.superAdminNotification.count({ where: { type, title } })) > 0) {
            return;
          }
          await this.admin.superAdminNotification
            .create({
              data: {
                type,
                title,
                body: `El negocio propio la emitió, pero no aparece en Facturas emitidas ni la ve el tenant: ${errorInfo(err).message}. Se reintenta cada hora.`,
                link: '/admin/platform-invoices',
              },
            })
            .catch(() => undefined);
        }
      },
    );
    return copied;
  }

  /**
   * URL firmada (GET) del PDF; el bucket de facturas es privado. Si la factura
   * aún no tiene PDF (falló al emitirla), se genera ahora.
   */
  async getPdfUrl(id: string): Promise<{ url: string }> {
    const inv = await this.admin.platformInvoice.findUnique({ where: { id } });
    if (!inv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    const key = inv.pdfUrl ?? (await this.ensurePdf(id));
    return { url: await this.files.getPresignedGetUrl('invoices', key, 300) };
  }

  /** PDF de una factura, verificando que pertenece al tenant (self-service). */
  async getPdfUrlForTenant(id: string, tenantId: string): Promise<{ url: string }> {
    const inv = await this.admin.platformInvoice.findFirst({ where: { id, tenantId } });
    if (!inv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    const key = inv.pdfUrl ?? (await this.ensurePdf(id));
    return { url: await this.files.getPresignedGetUrl('invoices', key, 300) };
  }

  /**
   * Genera (o vuelve a generar) el PDF de una factura y devuelve su clave. La
   * del negocio propio la pide a su factura real; la de numeración propia se
   * pinta aquí. 404 `pdf_not_available` si no se puede.
   */
  async ensurePdf(id: string, force = false): Promise<string> {
    const inv = await this.admin.platformInvoice.findUnique({
      where: { id },
      include: {
        lines: { orderBy: { position: 'asc' } },
        rectifiesInvoice: { select: { fullNumber: true, issuedAt: true } },
        invoice: { select: { tenantId: true } },
      },
    });
    if (!inv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    if (inv.pdfUrl && !force) return inv.pdfUrl;
    let key: string | null = null;
    let reason = 'no se pudo generar';
    try {
      if (inv.invoiceId) {
        key = inv.invoice
          ? await this.ownTenant.pdfKeyFor(inv.invoice.tenantId, inv.invoiceId, force)
          : null;
      } else {
        const settings = await this.getSettings();
        key = await this.renderPdf(inv.id, settings, {
          ...inv,
          lines: inv.lines,
          rectifies: inv.rectifiesInvoice,
        });
      }
    } catch (err) {
      reason = errorInfo(err).message;
      this.logger.warn(`PDF de la factura ${inv.fullNumber}: ${reason}`);
    }
    if (!key) {
      throw new NotFoundException({
        code: 'pdf_not_available',
        message: `No se pudo generar el PDF de la factura ${inv.fullNumber} (${reason}). Vuelve a intentarlo en unos minutos.`,
      });
    }
    await this.admin.platformInvoice.update({ where: { id }, data: { pdfUrl: key } });
    return key;
  }

  /**
   * Genera los PDF que faltan (facturas emitidas cuando la subida fallaba).
   * Idempotente: solo toca las que no tienen PDF. Por tandas.
   */
  async generateMissingPdfs(limit = 50): Promise<PlatformInvoicesPdfRepairDto> {
    const rows = await this.admin.platformInvoice.findMany({
      where: { pdfUrl: null },
      select: { id: true },
      orderBy: ISSUED_ORDER('asc'),
      take: limit,
    });
    let generated = 0;
    let failed = 0;
    for (const r of rows) {
      try {
        await this.ensurePdf(r.id);
        generated += 1;
      } catch {
        failed += 1;
      }
    }
    const remaining = await this.admin.platformInvoice.count({ where: { pdfUrl: null } });
    return { generated, failed, remaining };
  }

  /** Lo que hay que revisar: cobros sin factura, abonos pendientes y facturas sin PDF. */
  async review(): Promise<PlatformInvoicesReviewDto> {
    const [payments, credits, withoutPdf] = await Promise.all([
      this.admin.tenantSubscriptionPayment.findMany({
        where: {
          status: { in: [...INVOICEABLE_PAYMENT_STATUSES] },
          voidedAt: null,
          amount: { gt: 0 },
          invoice: null,
          tenant: { billingExempt: false },
        },
        select: {
          id: true,
          tenantId: true,
          amount: true,
          provider: true,
          paidAt: true,
          refundedAmount: true,
          invoicingError: true,
          invoicingFailedAt: true,
          tenant: { select: { name: true } },
        },
        orderBy: [{ invoicingFailedAt: { sort: 'desc', nulls: 'last' } }, { paidAt: 'desc' }],
        take: 200,
      }),
      this.admin.platformInvoice.findMany({
        where: { creditPendingAmount: { gt: 0 } },
        select: {
          id: true,
          fullNumber: true,
          tenantId: true,
          tenantName: true,
          creditPendingAmount: true,
          creditPendingReason: true,
          creditError: true,
          creditFailedAt: true,
        },
        orderBy: { creditFailedAt: 'desc' },
        take: 200,
      }),
      this.admin.platformInvoice.count({ where: { pdfUrl: null } }),
    ]);
    // Lo que le falta a cada tenant (para «Pedir datos»).
    const missingOf = new Map<string, string[]>();
    for (const id of new Set(payments.map((p) => p.tenantId))) {
      missingOf.set(id, await tenantFiscalDataMissing(this.admin, id));
    }
    return {
      uninvoiced: payments.map((p) => ({
        fiscalMissing: missingOf.get(p.tenantId) ?? [],
        paymentId: p.id,
        tenantId: p.tenantId,
        tenantName: p.tenant.name,
        amount: Number(p.amount),
        provider: p.provider,
        paidAt: p.paidAt?.toISOString() ?? null,
        refundedAmount: Number(p.refundedAmount),
        error: p.invoicingError,
        failedAt: p.invoicingFailedAt?.toISOString() ?? null,
      })),
      pendingCredits: credits.map((c) => ({
        invoiceId: c.id,
        fullNumber: c.fullNumber,
        tenantId: c.tenantId,
        tenantName: c.tenantName,
        amount: Number(c.creditPendingAmount),
        reason: c.creditPendingReason,
        error: c.creditError,
        failedAt: c.creditFailedAt?.toISOString() ?? null,
      })),
      withoutPdf,
    };
  }

  /**
   * Reenvía la factura por correo al email de facturación ACTUAL del tenant.
   * Dice a quién se envió; 400 si no hay a quién o la dirección está bloqueada;
   * 429 si se reenvió hace menos de 5 minutos.
   */
  async resend(id: string): Promise<PlatformInvoiceResendDto> {
    const inv = await this.admin.platformInvoice.findUnique({
      where: { id },
      include: { tenant: { select: { billingEmail: true, deletedAt: true } } },
    });
    if (!inv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    if (inv.tenant.deletedAt) {
      throw new BadRequestException({
        code: 'tenant_anonymized',
        message: 'El tenant se dio de baja y sus datos se borraron: no se le puede escribir',
      });
    }
    const to = inv.tenant.billingEmail ?? inv.tenantEmail;
    if (!to) {
      throw new BadRequestException({
        code: 'no_billing_email',
        message: 'El tenant no tiene email de facturación: añádelo en su ficha',
      });
    }
    if (inv.lastSentAt && Date.now() - inv.lastSentAt.getTime() < RESEND_COOLDOWN_MS) {
      throw new HttpException(
        {
          code: 'resent_recently',
          message: 'Ya se reenvió hace menos de 5 minutos: espera un poco antes de repetirlo',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const settings = await this.getSettings();
    const result = await this.sendEmail({ ...inv, tenantEmail: to }, settings);
    if (result.suppressed) {
      throw new BadRequestException({
        code: 'email_not_sent',
        message: `No se envió: ${result.suppressed}`,
      });
    }
    await this.admin.platformInvoice.update({ where: { id }, data: { lastSentAt: new Date() } });
    return { sentTo: to };
  }

  // ---- rectificativas ----

  /**
   * Rectifica una factura de suscripción en la serie de rectificativas:
   * - `substitution`: la sustituye con los mismos importes y los datos fiscales
   *   actuales del tenant (corrige razón social, NIF o domicilio);
   * - `differences`: abono en negativo, total (anula la factura) o parcial.
   * Una factura sustituida ya no se rectifica: se rectifica su sustitutiva.
   * Lo ya abonado se calcula dentro de la transacción con la factura
   * bloqueada: dos abonos a la vez no pasan de su total.
   */
  async rectify(id: string, input: RectifyPlatformInvoiceInput): Promise<PlatformInvoiceDto> {
    const original = await this.admin.platformInvoice.findUnique({
      where: { id },
      include: { tenant: true },
    });
    if (!original) {
      throw new NotFoundException({ code: 'invoice_not_found', message: 'Factura no encontrada' });
    }
    if (original.invoiceId) {
      // Emitida por el negocio propio: se rectifica allí (Facturas), y la
      // rectificativa aparece aquí sola.
      throw new BadRequestException({
        code: 'rectify_in_own_tenant',
        message:
          input.method === 'substitution'
            ? `Para corregir los datos del cliente de ${original.fullNumber} usa «Corregir datos»`
            : `Abona la factura ${original.fullNumber} desde Facturas del negocio propio: la rectificativa aparecerá aquí sola`,
      });
    }
    // Una sustitutiva es la factura que vale: se puede volver a rectificar. Un
    // abono, no.
    const rectifiable =
      original.invoiceType === 'F1' || original.correctionMethod === 'substitution';
    if (!rectifiable) {
      throw new BadRequestException({
        code: 'invoice_not_rectifiable',
        message: 'Un abono no se puede rectificar: rectifica la factura que abona',
      });
    }
    const settings = await this.getSettings();
    if (settings.missing.length > 0) {
      throw new BadRequestException({
        code: 'platform_billing_incomplete',
        message: `Faltan datos del emisor: ${settings.missing.join(', ')}`,
      });
    }

    const taxRate = Number(original.taxRate);
    const tenant = original.tenant;
    const current = {
      name: tenant.billingLegalName?.trim() || tenant.name,
      taxId: tenant.taxId,
      address: formatAddress(
        tenant.billingAddress,
        tenant.billingPostalCode,
        tenant.billingCity,
        tenant.country,
      ),
    };
    const currentMissing = missingFiscalData({
      name: current.name,
      taxId: tenant.taxId,
      address: tenant.billingAddress,
      city: tenant.billingCity,
      postalCode: tenant.billingPostalCode,
      country: tenant.country,
    });
    const originalLines = await this.admin.platformInvoiceLine.findMany({
      where: { platformInvoiceId: original.id },
      orderBy: { position: 'asc' },
    });

    // Serie propia de rectificativas por año de emisión.
    const year = String(todayInTimezone('Europe/Madrid').getUTCFullYear());
    const series = `R${year}`;
    const { created, lines } = await this.admin.$transaction(async (tx) => {
      // La factura rectificada, bloqueada: lo abonado se lee dentro.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform_invoice_rectify:${original.id}`}))`;
      const fresh = await tx.platformInvoice.findUniqueOrThrow({
        where: { id: original.id },
        select: {
          status: true,
          rectifications: { select: { fullNumber: true, correctionMethod: true, total: true } },
        },
      });
      const substitute = fresh.rectifications.find((r) => r.correctionMethod === 'substitution');
      if (fresh.status === 'rectified' || substitute) {
        throw new BadRequestException({
          code: 'invoice_substituted',
          message: `Esta factura está sustituida${substitute ? ` por la ${substitute.fullNumber}` : ''}: rectifica la sustitutiva`,
        });
      }
      if (fresh.status === 'cancelled') {
        throw new BadRequestException({
          code: 'invoice_already_cancelled',
          message: 'Esta factura ya está abonada por completo',
        });
      }
      const total = Number(original.total);
      const credited = fresh.rectifications
        .filter((r) => r.correctionMethod === 'differences')
        .reduce((acc, r) => acc - Number(r.total), 0);
      const remaining = round2(total - credited);

      let recipient: { name: string; taxId: string | null; address: string | null };
      let header: { base: number; taxAmount: number; total: number };
      let rectLines: LineData[];
      let originalStatus: string | null = null;

      if (input.method === 'substitution') {
        if (credited > 0) {
          throw new BadRequestException({
            code: 'invoice_partially_credited',
            message: 'La factura tiene abonos: no se puede sustituir',
          });
        }
        if (currentMissing.length > 0) {
          throw new BadRequestException({
            code: 'tenant_billing_incomplete',
            message: `El tenant aún no tiene completos sus datos de facturación: ${currentMissing.join(', ')}`,
            details: { missing: currentMissing },
          });
        }
        recipient = current;
        header = {
          base: Number(original.baseAmount),
          taxAmount: Number(original.taxAmount),
          total,
        };
        rectLines =
          originalLines.length > 0
            ? originalLines.map((l, i) => ({
                kind: l.kind,
                description: l.description,
                quantity: l.quantity,
                unitAmount: Number(l.unitAmount),
                baseAmount: Number(l.baseAmount),
                taxRate: Number(l.taxRate),
                taxAmount: Number(l.taxAmount),
                total: Number(l.total),
                position: i,
              }))
            : [
                {
                  kind: 'plan',
                  description: original.concept ?? `Suscripción ${original.planName ?? ''}`.trim(),
                  quantity: 1,
                  unitAmount: header.base,
                  baseAmount: header.base,
                  taxRate,
                  taxAmount: header.taxAmount,
                  total,
                  position: 0,
                },
              ];
        originalStatus = 'rectified';
      } else {
        const gross = round2(input.amount ?? remaining);
        if (gross <= 0 || gross > remaining + 0.005) {
          throw new BadRequestException({
            code: 'credit_exceeds_invoice',
            message: `Como máximo se pueden abonar ${eur(remaining)} de esta factura`,
          });
        }
        const split = splitGrossCents(Math.round(gross * 100), taxRate);
        header = {
          base: -split.baseCents / 100,
          taxAmount: -split.taxCents / 100,
          total: -gross,
        };
        recipient =
          currentMissing.length === 0
            ? current
            : {
                name: original.tenantName,
                taxId: original.tenantTaxId,
                address: original.tenantAddress,
              };
        rectLines = [
          {
            kind: 'adjustment',
            description: `Abono de la factura ${original.fullNumber}`,
            quantity: 1,
            unitAmount: header.base,
            baseAmount: header.base,
            taxRate,
            taxAmount: header.taxAmount,
            total: header.total,
            position: 0,
          },
        ];
        if (remaining - gross < 0.005) originalStatus = 'cancelled';
      }

      // Serializa la numeración de la serie (dos rectificativas a la vez).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform_invoice:${series}`}))`;
      const last = await tx.platformInvoice.findFirst({
        where: { series },
        orderBy: { number: 'desc' },
        select: { number: true },
      });
      const number = (last?.number ?? 0) + 1;
      const fullNumber = `${settings.seriesPrefix}-R-${year}-${String(number).padStart(4, '0')}`;
      const invoice = await tx.platformInvoice.create({
        data: {
          series,
          number,
          fullNumber,
          invoiceType: input.rectificationType,
          rectifiesInvoiceId: original.id,
          rectificationReason: input.reason,
          correctionMethod: input.method,
          tenantId: original.tenantId,
          tenantName: recipient.name,
          tenantTaxId: recipient.taxId,
          tenantEmail: tenant.billingEmail ?? original.tenantEmail,
          tenantAddress: recipient.address,
          planSlug: original.planSlug,
          planName: original.planName,
          concept: original.concept,
          periodStart: original.periodStart,
          periodEnd: original.periodEnd,
          baseAmount: header.base,
          taxRate,
          taxAmount: header.taxAmount,
          total: header.total,
          currency: original.currency,
        },
      });
      await tx.platformInvoiceLine.createMany({
        data: rectLines.map((l) => ({ ...l, platformInvoiceId: invoice.id })),
      });
      if (originalStatus) {
        await tx.platformInvoice.update({
          where: { id: original.id },
          data: { status: originalStatus },
        });
      }
      return { created: invoice, lines: rectLines };
    });

    try {
      const key = await this.renderPdf(created.id, settings, {
        ...created,
        lines,
        rectifies: { fullNumber: original.fullNumber, issuedAt: original.issuedAt },
      });
      await this.admin.platformInvoice.update({ where: { id: created.id }, data: { pdfUrl: key } });
    } catch (err) {
      this.logger.warn(`PDF rectificativa ${created.fullNumber} falló: ${(err as Error).message}`);
    }
    await this.sendEmail(created, settings).catch((err) =>
      this.logger.warn(
        `Email rectificativa ${created.fullNumber} falló: ${(err as Error).message}`,
      ),
    );
    // Copia contable en Holded (best-effort; no-op si no está activa).
    await this.holded.pushBestEffort(created.id);

    const row = await this.admin.platformInvoice.findUniqueOrThrow({
      where: { id: created.id },
      include: INVOICE_INCLUDE,
    });
    return this.invoiceToDto(row);
  }

  /**
   * «Corregir datos» de una factura de suscripción emitida por el negocio
   * propio: la sustituye allí con los mismos importes y los datos fiscales
   * actuales del tenant; el cobro pasa a la sustitutiva, que se copia aquí sola.
   */
  async substituteOwnTenant(id: string, reason: string): Promise<PlatformInvoiceDto> {
    const pinv = await this.admin.platformInvoice.findUnique({
      where: { id },
      include: { invoice: { select: { tenantId: true } }, tenant: true },
    });
    if (!pinv) throw new NotFoundException({ code: 'invoice_not_found', message: 'No encontrada' });
    if (!pinv.invoiceId || !pinv.invoice) {
      throw new BadRequestException({
        code: 'not_own_tenant_invoice',
        message: 'Esta factura no la emitió el negocio propio: usa «Rectificar»',
      });
    }
    // Ya se emitió en un intento anterior y solo faltaba copiarla: se termina.
    const pending = await this.copyPendingSubstitute(pinv.invoiceId);
    if (pending) return this.substituteCopy(pending);
    const t = pinv.tenant;
    const missing = missingFiscalData({
      name: t.billingLegalName?.trim() || t.name,
      taxId: t.taxId,
      address: t.billingAddress,
      city: t.billingCity,
      postalCode: t.billingPostalCode,
      country: t.country,
    });
    if (missing.length > 0) {
      throw new BadRequestException({
        code: 'tenant_billing_incomplete',
        message: `El tenant aún no tiene completos sus datos de facturación: ${missing.join(', ')}`,
        details: { missing },
      });
    }
    const substituteId = await this.ownTenant.substitute({
      ownTenantId: pinv.invoice.tenantId,
      invoiceId: pinv.invoiceId,
      tenantId: pinv.tenantId,
      reason,
    });
    // La copia la hace el aviso de emisión; por si llegó antes de mover el cobro.
    await this.mirrorOwnTenantRectification(pinv.invoice.tenantId, substituteId);
    return this.substituteCopy(substituteId);
  }

  private async substituteCopy(substituteId: string): Promise<PlatformInvoiceDto> {
    const copy = await this.admin.platformInvoice.findUnique({
      where: { invoiceId: substituteId },
      include: INVOICE_INCLUDE,
    });
    if (!copy) {
      throw new ConflictException({
        code: 'substitute_not_copied',
        message: 'La sustitutiva se emitió en el negocio propio pero aún no aparece aquí',
      });
    }
    return this.invoiceToDto(copy);
  }

  // ---- helpers ----

  private async sendEmail(
    inv: {
      fullNumber: string;
      tenantEmail: string | null;
      /** Tenant de la factura (historial de correos). */
      tenantId?: string | null;
      total: unknown;
      currency: string;
      invoiceType?: string;
      concept?: string | null;
      issuedAt?: Date;
    },
    settings: PlatformBillingSettingsDto,
  ): Promise<{ suppressed?: string | null }> {
    if (!inv.tenantEmail) return { suppressed: 'sin email de facturación' };
    const isRect = !!inv.invoiceType && inv.invoiceType !== 'F1';
    const title = isRect ? 'Factura rectificativa' : 'Factura';
    const emitter = settings.legalName || 'TrasterOS';
    const date = inv.issuedAt ? ` del ${madridDate(inv.issuedAt)}` : '';
    const concept = inv.concept ? ` (${inv.concept})` : '';
    const html = `<p>Tu ${title.toLowerCase()} <strong>${esc(inv.fullNumber)}</strong>${esc(date)} por ${eur(
      Number(inv.total),
    )}${esc(concept)} ya está disponible.</p><p>Puedes descargarla desde tu panel, en <strong>Configuración → Suscripción → Facturas y pagos</strong>. Gracias por confiar en ${esc(
      emitter,
    )}.</p>`;
    const text = [
      `Tu ${title.toLowerCase()} ${inv.fullNumber}${date} por ${eur(Number(inv.total))}${concept} ya está disponible.`,
      '',
      'Puedes descargarla desde tu panel, en Configuración → Suscripción → Facturas y pagos.',
      '',
      `Gracias por confiar en ${emitter}.`,
    ].join('\n');
    const result = await this.email.sendRendered({
      to: inv.tenantEmail,
      kind: 'saas_invoice',
      ...(inv.tenantId !== undefined ? { aboutTenantId: inv.tenantId } : {}),
      subject: `${title} ${inv.fullNumber}`,
      html,
      text,
    });
    return { suppressed: result.suppressed ?? null };
  }

  private async renderPdf(
    id: string,
    settings: PlatformBillingSettingsDto,
    inv: RenderInvoice,
  ): Promise<string> {
    const html = this.renderHtml(settings, inv);
    const { page, release } = await this.pdfBrowser.openPage();
    try {
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({
        format: 'A4',
        margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
        printBackground: true,
      });
      const key = `platform/${id}-${inv.fullNumber.replace(/\//g, '_')}.pdf`;
      // Por `FilesService`: construye el endpoint de MinIO con protocolo y puerto
      // (el cliente propio que había aquí usaba solo el host y fallaba siempre).
      return await this.files.putObject({
        bucket: 'invoices',
        key,
        body: Buffer.from(pdf),
        contentType: 'application/pdf',
      });
    } finally {
      await release();
    }
  }

  private renderHtml(s: PlatformBillingSettingsDto, inv: RenderInvoice): string {
    const period =
      inv.periodStart && inv.periodEnd
        ? `${madridDate(inv.periodStart)} – ${madridDate(inv.periodEnd)}`
        : '';
    const issuer = [
      s.legalName,
      s.taxId ? `NIF: ${s.taxId}` : '',
      s.address,
      [s.postalCode, s.city].filter(Boolean).join(' '),
      s.country,
    ]
      .filter(Boolean)
      .map((l) => esc(String(l)))
      .join('<br>');
    const client = [
      inv.tenantName,
      inv.tenantTaxId ? `NIF: ${inv.tenantTaxId}` : '',
      ...(inv.tenantAddress ?? '').split('\n'),
    ]
      .filter(Boolean)
      .map((l) => esc(String(l)))
      .join('<br>');
    // Filas del detalle: una por línea (plan + add-ons); si no hay líneas, cae a
    // la línea única del concepto (facturas antiguas / pago manual sin desglose).
    const lines = inv.lines ?? [];
    const rowsHtml =
      lines.length > 0
        ? lines
            .map(
              (l) =>
                `<tr><td>${esc(l.description)}${
                  l.quantity > 1 ? ` <span class="muted">×${l.quantity}</span>` : ''
                }</td><td class="n">${eur(Number(l.baseAmount))}</td></tr>`,
            )
            .join('')
        : `<tr><td>${esc(inv.concept ?? `Suscripción ${inv.planName ?? 'TrasterOS'}`)}${
            period ? ` · ${esc(period)}` : ''
          }</td><td class="n">${eur(Number(inv.baseAmount))}</td></tr>`;
    const isRect = !!inv.invoiceType && inv.invoiceType !== 'F1';
    const rectBlock = isRect
      ? `<div class="muted">Tipo: ${esc(inv.invoiceType ?? '')} · ${
          inv.correctionMethod === 'substitution' ? 'Por sustitución' : 'Por diferencias'
        }${
          inv.rectifies
            ? ` · Rectifica la factura ${esc(inv.rectifies.fullNumber)} de ${madridDate(inv.rectifies.issuedAt)}`
            : ''
        }</div>${
          inv.rectificationReason
            ? `<div class="muted">Motivo: ${esc(inv.rectificationReason)}</div>`
            : ''
        }`
      : '';
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
      body{font-family:Arial,Helvetica,sans-serif;color:#111;font-size:12px}
      h1{font-size:20px;margin:0 0 4px}
      .row{display:flex;justify-content:space-between;margin-top:24px}
      .box{width:48%}
      table{width:100%;border-collapse:collapse;margin-top:28px}
      th,td{border-bottom:1px solid #ddd;padding:8px;text-align:left}
      td.n,th.n{text-align:right}
      .totals{margin-top:16px;margin-left:auto;width:40%}
      .totals div{display:flex;justify-content:space-between;padding:4px 0}
      .totals .grand{font-weight:bold;font-size:14px;border-top:2px solid #111;margin-top:4px;padding-top:8px}
      .muted{color:#666}
    </style></head><body>
      <h1>${isRect ? 'Factura rectificativa' : 'Factura'} ${esc(inv.fullNumber)}</h1>
      ${rectBlock}
      <div class="muted">Fecha de expedición: ${madridDate(inv.issuedAt)}</div>
      ${period ? `<div class="muted">Periodo facturado: ${esc(period)}</div>` : ''}
      <div class="row">
        <div class="box"><strong>Emisor</strong><br>${issuer || '—'}</div>
        <div class="box"><strong>Cliente</strong><br>${client || '—'}</div>
      </div>
      <table><thead><tr><th>Concepto</th><th class="n">Base</th></tr></thead>
      <tbody>${rowsHtml}</tbody></table>
      <div class="totals">
        <div><span>Base imponible</span><span>${eur(Number(inv.baseAmount))}</span></div>
        <div><span>IVA (${Number(inv.taxRate)}%)</span><span>${eur(Number(inv.taxAmount))}</span></div>
        <div class="grand"><span>Total</span><span>${eur(Number(inv.total))}</span></div>
      </div>
    </body></html>`;
  }

  /** Cierra el Chromium al apagar (antes quedaba vivo: uno por arranque del API). */
  async onModuleDestroy(): Promise<void> {
    await this.pdfBrowser.close();
  }

  private settingsToDto(r: {
    legalName: string;
    taxId: string;
    address: string | null;
    city: string | null;
    postalCode: string | null;
    country: string;
    email: string | null;
    taxRate: unknown;
    seriesPrefix: string;
    enabled: boolean;
    pricesIncludeVat: boolean;
    ownTenant?: { id: string; name: string; slug: string } | null;
  }): PlatformBillingSettingsDto {
    return {
      missing: missingFiscalData({
        name: r.legalName,
        taxId: r.taxId,
        address: r.address,
        city: r.city,
        postalCode: r.postalCode,
        country: r.country,
      }),
      ownTenant: r.ownTenant ?? null,
      legalName: r.legalName,
      taxId: r.taxId,
      address: r.address,
      city: r.city,
      postalCode: r.postalCode,
      country: r.country,
      email: r.email,
      taxRate: Number(r.taxRate),
      seriesPrefix: r.seriesPrefix,
      enabled: r.enabled,
      pricesIncludeVat: r.pricesIncludeVat,
    };
  }

  private invoiceToDto(r: {
    id: string;
    fullNumber: string;
    tenantId: string;
    tenantName: string;
    tenantTaxId: string | null;
    tenantAddress: string | null;
    planName: string | null;
    concept: string | null;
    periodStart: Date | null;
    periodEnd: Date | null;
    baseAmount: unknown;
    taxRate: unknown;
    taxAmount: unknown;
    total: unknown;
    currency: string;
    status: string;
    issuedAt: Date;
    pdfUrl: string | null;
    paymentId: string | null;
    invoiceType: string;
    rectificationReason: string | null;
    correctionMethod: string | null;
    invoiceId?: string | null;
    creditPendingAmount?: unknown;
    creditError?: string | null;
    rectifiesInvoice?: {
      id: string;
      fullNumber: string;
      baseAmount: unknown;
      taxAmount: unknown;
      total: unknown;
    } | null;
    rectifications?: {
      id: string;
      fullNumber: string;
      correctionMethod: string | null;
      total: unknown;
    }[];
    lines?: Array<LineRow & { id: string }>;
  }): PlatformInvoiceDto {
    return {
      id: r.id,
      fullNumber: r.fullNumber,
      tenantId: r.tenantId,
      tenantName: r.tenantName,
      tenantTaxId: r.tenantTaxId,
      planName: r.planName,
      concept: r.concept ?? (r.planName ? `Suscripción ${r.planName}` : null),
      periodStart: r.periodStart?.toISOString() ?? null,
      periodEnd: r.periodEnd?.toISOString() ?? null,
      baseAmount: Number(r.baseAmount),
      taxRate: Number(r.taxRate),
      taxAmount: Number(r.taxAmount),
      total: Number(r.total),
      currency: r.currency,
      status: r.status,
      issuedAt: r.issuedAt.toISOString(),
      hasPdf: Boolean(r.pdfUrl),
      paymentId: r.paymentId,
      ownTenantInvoiceId: r.invoiceId ?? null,
      missing: [
        ...(!r.tenantTaxId
          ? ['NIF']
          : isValidSpanishTaxId(r.tenantTaxId) || isForeignAddress(r.tenantAddress)
            ? []
            : ['NIF válido']),
        ...(r.tenantAddress ? [] : ['Domicilio']),
      ],
      invoiceType: r.invoiceType,
      rectifies: r.rectifiesInvoice
        ? {
            id: r.rectifiesInvoice.id,
            fullNumber: r.rectifiesInvoice.fullNumber,
            baseAmount: Number(r.rectifiesInvoice.baseAmount),
            taxAmount: Number(r.rectifiesInvoice.taxAmount),
            total: Number(r.rectifiesInvoice.total),
          }
        : null,
      rectificationReason: r.rectificationReason,
      correctionMethod: r.correctionMethod,
      rectifiedBy: (r.rectifications ?? []).map((x) => ({
        id: x.id,
        fullNumber: x.fullNumber,
        correctionMethod: x.correctionMethod,
        total: Number(x.total),
      })),
      lines: (r.lines ?? []).map(
        (l): PlatformInvoiceLineDto => ({
          id: l.id,
          kind: l.kind,
          description: l.description,
          quantity: l.quantity,
          unitAmount: Number(l.unitAmount),
          baseAmount: Number(l.baseAmount),
          taxRate: Number(l.taxRate),
          taxAmount: Number(l.taxAmount),
          total: Number(l.total),
        }),
      ),
      creditPending:
        Number(r.creditPendingAmount ?? 0) > 0
          ? { amount: Number(r.creditPendingAmount), error: r.creditError ?? null }
          : null,
    };
  }
}

/** Domicilio en líneas: calle / CP + población / país (si no es España). */
export function formatAddress(
  address: string | null,
  postalCode: string | null,
  city: string | null,
  country: string | null,
): string | null {
  if (!address?.trim()) return null;
  const cityLine = [postalCode, city].filter((v) => v?.trim()).join(' ');
  return [address.trim(), cityLine, country && country !== 'ES' ? country : '']
    .filter(Boolean)
    .join('\n');
}

/**
 * Cliente de una factura del negocio propio tal como quedó al emitirla, con el
 * domicilio en el formato de las facturas de suscripción. null si no lo guardó.
 */
function recipientOf(inv: {
  recipientSnapshot: unknown;
  customerNameSnapshot: string | null;
  customerTaxIdSnapshot: string | null;
  customerAddressSnapshot: string | null;
}): { tenantName: string; tenantTaxId: string | null; tenantAddress: string | null } | null {
  if (inv.customerNameSnapshot === null) return null;
  const r = inv.recipientSnapshot as InvoiceRecipientData | null;
  return {
    tenantName: inv.customerNameSnapshot,
    tenantTaxId: inv.customerTaxIdSnapshot,
    tenantAddress: r
      ? formatAddress(r.address, r.postalCode, r.city, r.country)
      : inv.customerAddressSnapshot,
  };
}

/** Domicilio de fuera de España (`formatAddress` pone el país en la última línea). */
function isForeignAddress(address: string | null): boolean {
  const last = address?.split('\n').pop()?.trim() ?? '';
  return /^[A-Z]{2}$/.test(last) && last !== 'ES';
}

/** Fila de detalle para el render (desde Prisma o construida en `issueForPayment`). */
interface LineRow {
  kind: string;
  description: string;
  quantity: number;
  unitAmount: unknown;
  baseAmount: unknown;
  taxRate: unknown;
  taxAmount: unknown;
  total: unknown;
}
