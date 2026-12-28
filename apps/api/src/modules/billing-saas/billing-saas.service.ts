import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  computeChargeSeries,
  couponDurationMonths,
  extraUnitsFor,
  normalizePlanFeatures,
  planSupportsYearly,
  saasCancelVoidedByPayment,
} from '@storageos/shared';
import StripeSDK from 'stripe';

import { claimAlert } from '../admin/alert-state';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';
import { StripeGateway } from '../payments/stripe.gateway';

import { startAddonCharges } from './addon-charge-start';
import { billableUnits } from './billable-units';
import { PlatformCouponsService } from './platform-coupons.service';
import {
  addMonthsUtc,
  couponMonthsLeftAt,
  effectiveCycle,
  SUSPENDED_FOR_NONPAYMENT,
  subscriptionDueDate,
} from './platform-due';
import { PlatformInvoicesService } from './platform-invoices.service';
import { amountToCharge, platformPricing, type PlatformPricing } from './platform-pricing';
import { PlatformSepaDebitsService } from './platform-sepa/platform-sepa-debits.service';
import { PlatformSepaMandateService } from './platform-sepa/platform-sepa-mandate.service';
import { acceptContractedQuoteOffers } from './quote-offers/quote-offer-state';
import { addonFitsPlan, SaasAddonsService } from './saas-addons.service';
import {
  isLiveStripeStatus,
  type StripeSubscriptionLike,
  subscriptionSyncArgs,
  TERMINAL_STRIPE_STATUSES,
} from './stripe-subscription';
import { subscriptionDueOf } from './subscription-due.loader';
import { assertTenantFiscalData } from './tenant-fiscal-data';

import type { RequestMeta } from '../auth/auth.service';
import type { Prisma, SubscriptionStatus } from '@storageos/database';
import type {
  BillingCycle,
  BillingSessionResponseDto,
  SubscriptionCouponPreviewDto,
  SubscriptionPlanDto,
  TenantSubscriptionDto,
  TenantSubscriptionPaymentDto,
} from '@storageos/shared';

/** Mapea el `status` de una factura de Stripe a nuestro estado de pago. */
function mapInvoiceStatus(status: string | null): string {
  switch (status) {
    case 'paid':
      return 'paid';
    case 'uncollectible':
      return 'failed';
    case 'void':
      return 'void';
    default:
      return 'pending'; // draft | open
  }
}

function unixToDate(seconds: number | null | undefined): Date | null {
  return seconds ? new Date(seconds * 1000) : null;
}

/**
 * Suma `months` meses a una fecha, ajustando el desbordamiento de fin de mes
 * (31 ene + 1 mes → 28/29 feb, no 3 mar).
 */
function addMonths(date: Date, months: number): Date {
  const d = new Date(date);
  const day = d.getDate();
  d.setMonth(d.getMonth() + months);
  if (d.getDate() < day) d.setDate(0);
  return d;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

function diffInDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / MS_PER_DAY);
}

/** Fila de `tenant_subscription_payments` → DTO. */
function toPaymentDto(r: {
  id: string;
  provider: string;
  status: string;
  amount: unknown;
  discount: unknown;
  currency: string;
  planSlug: string | null;
  planName: string | null;
  description: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  paidAt: Date | null;
  invoiceUrl: string | null;
  pdfUrl: string | null;
  createdAt: Date;
  refundedAmount?: unknown;
  disputedAt?: Date | null;
  externalId?: string | null;
  voidedAt?: Date | null;
  voidReason?: string | null;
}): TenantSubscriptionPaymentDto {
  return {
    id: r.id,
    provider: r.provider,
    status: r.status,
    amount: Number(r.amount),
    discount: r.discount === null || r.discount === undefined ? null : Number(r.discount),
    currency: r.currency,
    planSlug: r.planSlug,
    planName: r.planName,
    description: r.description,
    periodStart: r.periodStart?.toISOString() ?? null,
    periodEnd: r.periodEnd?.toISOString() ?? null,
    paidAt: r.paidAt?.toISOString() ?? null,
    invoiceUrl: r.invoiceUrl,
    pdfUrl: r.pdfUrl,
    createdAt: r.createdAt.toISOString(),
    refundedAmount: Number(r.refundedAmount ?? 0),
    disputed: Boolean(r.disputedAt),
    voidedAt: r.voidedAt?.toISOString() ?? null,
    voidReason: r.voidReason ?? null,
    voidable: isVoidableManualPayment(r),
    refundable: isRefundableGatewayPayment(r),
  };
}

/** Pasarelas que cobran solas: sus pagos no se anulan a mano. */
const AUTOMATIC_PROVIDERS = new Set(['sepa', 'redsys']);

/**
 * Un pago registrado a mano (sin id de Stripe, ni remesa SEPA ni Redsys),
 * cobrado y sin devoluciones: se puede anular si se registró por error.
 */
/**
 * Un pago de la cuota cobrado por el TPV (Redsys) de la plataforma y no
 * devuelto entero: se puede registrar su devolución o contracargo.
 */
export function isRefundableGatewayPayment(r: {
  provider: string;
  status: string;
  refundedAmount?: unknown;
  voidedAt?: Date | null;
  amount?: unknown;
}): boolean {
  return (
    r.provider === 'redsys' &&
    (r.status === 'paid' || r.status === 'partially_refunded') &&
    !r.voidedAt &&
    Number(r.refundedAmount ?? 0) < Number(r.amount ?? 0)
  );
}

export function isVoidableManualPayment(r: {
  provider: string;
  status: string;
  externalId?: string | null;
  refundedAmount?: unknown;
  voidedAt?: Date | null;
}): boolean {
  return (
    r.status === 'paid' &&
    !r.externalId &&
    !AUTOMATIC_PROVIDERS.has(r.provider) &&
    !r.voidedAt &&
    Number(r.refundedAmount ?? 0) === 0
  );
}

// El SDK de Stripe exporta `Stripe` como namespace y como clase con el mismo
// nombre. El import por defecto resuelve al constructor; para acceder a los
// tipos anidados (Stripe.Checkout.Session, Stripe.BillingPortal.Session)
// usamos los tipos inferidos del cliente. Patron alineado con
// `stripe.gateway.ts`.
type StripeClient = InstanceType<typeof StripeSDK>;
type StripeInvoice = Awaited<ReturnType<StripeClient['invoices']['list']>>['data'][number];
type CheckoutSession = Awaited<ReturnType<StripeClient['checkout']['sessions']['create']>>;
type BillingPortalSession = Awaited<
  ReturnType<StripeClient['billingPortal']['sessions']['create']>
>;

/**
 * Mapea los `status` de Stripe Subscription a nuestro enum `subscription_status`.
 * Stripe usa: incomplete | incomplete_expired | trialing | active |
 * past_due | canceled | unpaid | paused.
 */
function mapStripeStatus(stripeStatus: string): SubscriptionStatus {
  switch (stripeStatus) {
    case 'trialing':
      return 'trial';
    case 'active':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
      return 'cancelled';
    case 'incomplete':
    case 'incomplete_expired':
    case 'paused':
      return 'expired';
    default:
      return 'expired';
  }
}

/**
 * Servicio de facturacion SaaS del tenant (Fase 8B).
 *
 * Distinto de `PaymentsService` (Fase 4): aquel se ocupa de que los tenants
 * cobren a sus inquilinos. Este se ocupa de que los tenants nos paguen a
 * nosotros (la plataforma) via Stripe Checkout + Billing Portal.
 *
 * - `createCheckoutSession`: redirige al tenant al Stripe Checkout para
 *   contratar / cambiar un plan. Si no tiene `stripeCustomerId`, lo crea
 *   primero y lo persiste en `tenant_subscriptions`.
 * - `createPortalSession`: redirige al Stripe Billing Portal donde el tenant
 *   puede gestionar su tarjeta, cancelar, descargar facturas, etc.
 * - `syncSubscriptionFromStripe`: invocado desde el webhook para mantener
 *   nuestra BD coherente con Stripe (status, currentPeriodEnd, cancelAtPeriodEnd).
 */
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * ¿Un pago de `months` meses por `gross` (con su descuento) es de la cuota
 * anual? Solo años enteros y si su importe se parece más al precio anual que
 * a las cuotas mensuales.
 */
function looksYearly(
  gross: number,
  months: number,
  priceMonthly: number,
  priceYearly: number,
  pricing: PlatformPricing,
): boolean {
  if (months < 12 || months % 12 !== 0 || !(priceYearly > 0)) return false;
  const years = months / 12;
  const yearly = amountToCharge(priceYearly, pricing) * years;
  const monthly = amountToCharge(priceMonthly, pricing) * months;
  return Math.abs(gross - yearly) < Math.abs(gross - monthly);
}

/** Otro aviso posterior ya ha leído (o está leyendo) el estado de la suscripción. */
class StaleStripeSyncError extends Error {}

/** Condición de escritura de un tratamiento con número (sin número, ninguna). */
function ticketGuard(ticket: number | undefined): { stripeSyncTicket?: number } {
  return ticket === undefined ? {} : { stripeSyncTicket: ticket };
}

/** La fila existe siempre: con número, «no encontrada» es que ya no es el último. */
function rethrowStaleSync(ticket: number | undefined) {
  return (err: unknown): never => {
    if (ticket !== undefined && (err as { code?: string }).code === 'P2025') {
      throw new StaleStripeSyncError();
    }
    throw err;
  };
}

/** Hasta dónde está pagada: con la renovación fallida, donde empieza ese periodo. */
function paidUntilOf(
  sub: Parameters<typeof subscriptionDueDate>[0] & { status: string; currentPeriodEnd: Date },
): Date {
  return sub.status === 'past_due' ? subscriptionDueDate(sub) : sub.currentPeriodEnd;
}

@Injectable()
export class BillingSaasService {
  private readonly logger = new Logger(BillingSaasService.name);
  private readonly stripe: StripeClient;

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly platformInvoices: PlatformInvoicesService,
    private readonly coupons: PlatformCouponsService,
    private readonly platformSepaMandates: PlatformSepaMandateService,
    private readonly stripeGateway: StripeGateway,
    private readonly addons: SaasAddonsService,
    private readonly sepaDebits: PlatformSepaDebitsService,
  ) {
    this.stripe = stripeGateway.getClient();
  }

  /** Lee la suscripcion vigente del tenant con su plan asociado. */
  async getCurrentSubscription(tenantId: string): Promise<TenantSubscriptionDto> {
    const sub = await this.prisma.withTenant(
      (tx) =>
        tx.tenantSubscription.findUnique({
          where: { tenantId },
          include: { plan: true, tenant: { select: { billingExempt: true } } },
        }),
      tenantId,
    );
    if (!sub) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene suscripcion',
      });
    }
    // Los cupones de la plataforma son globales (sin acceso desde el rol de la app).
    const coupon = sub.couponId
      ? await this.admin.platformCoupon.findUnique({ where: { id: sub.couponId } })
      : null;
    const dto = this.toDto(sub, coupon);
    // Bajada de plan programada al final del periodo pagado (decisión M6).
    if (sub.scheduledPlanId && sub.scheduledPlanAt) {
      const plan = await this.admin.subscriptionPlan.findUnique({
        where: { id: sub.scheduledPlanId },
        select: { name: true },
      });
      dto.scheduledPlanChange = {
        planId: sub.scheduledPlanId,
        planName: plan?.name ?? '—',
        cycle: sub.scheduledBillingCycle === 'yearly' ? 'yearly' : 'monthly',
        appliesAt: sub.scheduledPlanAt.toISOString(),
        requestedAt: sub.scheduledPlanRequestedAt?.toISOString() ?? null,
      };
    } else {
      dto.scheduledPlanChange = null;
    }
    return dto;
  }

  /**
   * Crea una Stripe Checkout Session para suscribir al tenant al plan
   * indicado. Devuelve la URL a la que redirigir el navegador.
   *
   * Si el tenant aun no tiene `stripeCustomerId`, lo creamos primero.
   */
  /**
   * Con precios +IVA, el TaxRate de Stripe (no incluido en el precio) que suma
   * el IVA. Se crea la primera vez y otra vez si cambia el tipo. Con IVA
   * incluido devuelve null (el precio de Stripe ya es el final).
   */
  private async stripeTaxRateIfExclusive(): Promise<string | null> {
    const s = await this.admin.platformBillingSettings.findFirst();
    if (!s || s.pricesIncludeVat) return null;
    const rate = Number(s.taxRate);
    if (s.stripeTaxRateId && Number(s.stripeTaxRatePercent) === rate) return s.stripeTaxRateId;
    const taxRate = await this.stripe.taxRates.create({
      display_name: 'IVA',
      percentage: rate,
      inclusive: false,
      country: 'ES',
      jurisdiction: 'ES',
    });
    await this.admin.platformBillingSettings.update({
      where: { id: s.id },
      data: { stripeTaxRateId: taxRate.id, stripeTaxRatePercent: rate },
    });
    return taxRate.id;
  }

  /** Una cuenta exenta no paga cuota: ni se suscribe ni cambia de plan pagando. */
  private async assertNotExempt(tenantId: string): Promise<void> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { billingExempt: true },
    });
    if (t?.billingExempt) {
      throw new BadRequestException({
        code: 'billing_exempt',
        message: 'Tu cuenta está exenta de cuota. Para cambiar de plan, contacta con soporte.',
      });
    }
  }

  /**
   * Comprueba un cupón para pagar por Stripe (Checkout o cambio de plan): tiene
   * que poder canjearlo el tenant con ese plan, y tener su cupón en Stripe con
   * las mismas reglas que las demás vías (solo el plan; «primeras N cuotas» =
   * N meses; en anual, la parte proporcional una vez).
   */
  private async stripeCouponFor(
    code: string,
    tenantId: string,
    plan: {
      id: string;
      name: string;
      priceMonthly: unknown;
      priceYearly: unknown;
      includedUnits: number | null;
    },
    yearly: boolean,
  ): Promise<{ couponId: string; code: string; stripeCouponId: string }> {
    const coupon = await this.coupons.resolveRedeemable(code, { tenantId, planId: plan.id });
    const extraUnits =
      plan.includedUnits != null
        ? extraUnitsFor(await billableUnits(this.admin, tenantId), plan.includedUnits)
        : 0;
    const frozen = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { extraUnitPrice: true },
    });
    const stripeCouponId = await this.coupons.stripeCouponForSubscription(coupon, {
      cycle: yearly ? 'yearly' : 'monthly',
      plan,
      extraUnits,
      extraUnitPrice: frozen?.extraUnitPrice != null ? Number(frozen.extraUnitPrice) : null,
    });
    if (!stripeCouponId) {
      throw new BadRequestException({
        code: 'coupon_not_in_stripe',
        message: 'Este cupón no se puede usar al pagar con tarjeta. Contacta con soporte.',
      });
    }
    return { couponId: coupon.id, code: coupon.code, stripeCouponId };
  }

  /**
   * Asigna un cupón a la suscripción del tenant (G3: el que escribe el propio
   * tenant en Suscripción; o el super admin desde el estado de cuenta). Queda
   * asignado y lo aplican todas las vías: con Stripe se pone en su
   * suscripción; con SEPA, Redsys o pago a mano, la deuda única lo descuenta
   * de las próximas cuotas.
   */
  async applyCouponToSubscription(args: {
    tenantId: string;
    code: string;
    /** `self` (el tenant en Suscripción), `admin` (estado de cuenta) u `offer` (propuesta). */
    source: 'self' | 'admin' | 'offer';
  }): Promise<TenantSubscriptionDto> {
    await this.assertNotExempt(args.tenantId);
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: args.tenantId },
      include: { plan: true },
    });
    if (!sub) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene suscripción',
      });
    }
    const plan = {
      id: sub.plan.id,
      name: sub.plan.name,
      priceMonthly: sub.planPriceMonthly ?? sub.plan.priceMonthly,
      priceYearly: sub.planPriceYearly ?? sub.plan.priceYearly,
      includedUnits: sub.plan.includedUnits,
    };
    if (sub.billingMode === 'stripe' && sub.stripeSubscriptionId) {
      const yearly =
        effectiveCycle(sub, {
          priceYearly: plan.priceYearly,
          includedUnits: plan.includedUnits,
        }) === 'yearly';
      const coupon = await this.stripeCouponFor(args.code, args.tenantId, plan, yearly);
      try {
        await this.stripe.subscriptions.update(sub.stripeSubscriptionId, {
          discounts: [{ coupon: coupon.stripeCouponId }],
        });
      } catch (err) {
        this.logger.warn(
          `No se pudo aplicar el cupón en Stripe (${args.tenantId}): ${String(err)}`,
        );
        throw new BadRequestException({
          code: 'stripe_api_error',
          message: 'No se pudo aplicar el cupón en Stripe. Inténtalo más tarde.',
        });
      }
      await this.coupons.assignToTenant(args.tenantId, coupon.code, {
        source: args.source,
        startsAt: new Date(),
      });
    } else {
      await this.coupons.assignToTenant(args.tenantId, args.code, { source: args.source });
    }
    return this.getCurrentSubscription(args.tenantId);
  }

  /**
   * Lo que pagaría el tenant en su próxima cuota con un cupón, antes de
   * aplicarlo (Suscripción). 400 con el motivo si no lo puede canjear.
   */
  async couponPreview(tenantId: string, code: string): Promise<SubscriptionCouponPreviewDto> {
    await this.assertNotExempt(tenantId);
    return this.coupons.previewForTenant(tenantId, code);
  }

  /**
   * Propuestas de cuota: se dan por aceptadas solas solo si el tenant ha
   * contratado exactamente lo propuesto (plan, ciclo, extras y cupón) y no lo
   * tenía ya al enviarla (decisión 10). Un cobro de lo de siempre no acepta
   * nada. Best-effort.
   */
  async acceptQuoteOffers(tenantId: string): Promise<void> {
    try {
      await acceptContractedQuoteOffers(this.admin, tenantId);
    } catch (err) {
      this.logger.warn(
        `No se pudieron cerrar las propuestas del tenant ${tenantId}: ${String(err)}`,
      );
    }
  }

  /**
   * Línea del plan en el Checkout. Quien conserva su plan paga el precio
   * congelado en su suscripción (decisión 6): si ya no es el del Price del
   * catálogo, la línea lleva su propio importe sobre el mismo producto.
   */
  private async checkoutPlanLine(
    priceId: string,
    plan: { priceMonthly: unknown; priceYearly: unknown },
    yearly: boolean,
    frozen: { planPriceMonthly: unknown; planPriceYearly: unknown } | null,
  ): Promise<
    | { price: string; quantity: number }
    | {
        price_data: {
          currency: string;
          product: string;
          unit_amount: number;
          recurring: { interval: 'month' | 'year' };
        };
        quantity: number;
      }
  > {
    const frozenPrice = frozen ? (yearly ? frozen.planPriceYearly : frozen.planPriceMonthly) : null;
    const catalogPrice = yearly ? plan.priceYearly : plan.priceMonthly;
    if (frozenPrice == null || Number(frozenPrice) === Number(catalogPrice)) {
      return { price: priceId, quantity: 1 };
    }
    // Con «+IVA» el Price es la base (el IVA lo suma el tipo impositivo): el
    // importe congelado está en la misma base que el del catálogo.
    const price = await this.stripe.prices.retrieve(priceId);
    const product = typeof price.product === 'string' ? price.product : price.product.id;
    return {
      price_data: {
        currency: price.currency,
        product,
        unit_amount: Math.round(Number(frozenPrice) * 100),
        recurring: { interval: yearly ? 'year' : 'month' },
      },
      quantity: 1,
    };
  }

  async createCheckoutSession(args: {
    tenantId: string;
    userId: string;
    planId: string;
    billingCycle?: BillingCycle;
    successUrl: string;
    cancelUrl: string;
    couponCode?: string | null;
    meta: RequestMeta;
  }): Promise<BillingSessionResponseDto> {
    await this.assertNotExempt(args.tenantId);
    // Resolver tenant + plan en paralelo. El tenant lo leemos por admin
    // porque necesitamos su email/nombre para Stripe Customer.
    const [tenant, plan, currentSub] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: args.tenantId } }),
      this.admin.subscriptionPlan.findUnique({ where: { id: args.planId } }),
      this.admin.tenantSubscription.findUnique({
        where: { tenantId: args.tenantId },
        select: {
          stripeSubscriptionId: true,
          status: true,
          billingMode: true,
          planId: true,
          planPriceMonthly: true,
          planPriceYearly: true,
          extraUnitPrice: true,
          stripeCheckoutSessionId: true,
        },
      }),
    ]);
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    // Evita crear una segunda suscripción Stripe (doble cobro): si ya hay una
    // viva, el cambio de plan va por `changePlan`, no por un checkout nuevo.
    // También con un pago pendiente: se arregla actualizando la tarjeta en el
    // portal de Stripe, no con otra suscripción (cobraría dos veces).
    if (
      currentSub?.stripeSubscriptionId &&
      currentSub.status !== 'cancelled' &&
      currentSub.status !== 'expired'
    ) {
      throw new BadRequestException({
        code: 'already_subscribed',
        message:
          currentSub.status === 'past_due'
            ? 'Tu suscripción tiene un pago pendiente. Actualiza la tarjeta en «Gestionar suscripción».'
            : 'Ya tienes una suscripción activa. Usa «Cambiar de plan» para cambiarla.',
      });
    }
    // La cuota se domicilia por SEPA: con un adeudo ya en el banco, una
    // suscripción de Stripe cobraría ese mes dos veces.
    if (currentSub?.billingMode === 'sepa') {
      const pendingDebit = await this.admin.platformSepaRemittanceItem.count({
        where: {
          tenantId: args.tenantId,
          itemStatus: 'pending',
          remittance: { status: { not: 'cancelled' } },
        },
      });
      if (pendingDebit > 0) {
        throw new BadRequestException({
          code: 'sepa_debit_pending',
          message:
            'Tu cuota de este mes ya se está cobrando por domiciliación. Cuando se cobre, podrás pasar a pagar con tarjeta.',
        });
      }
    }
    if (!plan) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    if (!plan.isActive) {
      throw new BadRequestException({ code: 'plan_inactive', message: 'El plan no esta activo' });
    }
    // Un plan oculto solo lo contrata quien ya lo tiene asignado o se lo han propuesto.
    if (
      !plan.isPublic &&
      plan.id !== currentSub?.planId &&
      !(await this.planOfferedTo(args.tenantId, plan.id))
    ) {
      throw new BadRequestException({ code: 'plan_not_available', message: 'Plan no disponible' });
    }
    const yearly = args.billingCycle === 'yearly';
    const samePlan = currentSub?.planId === plan.id;
    const priceId = yearly ? plan.stripePriceIdYearly : plan.stripePriceId;
    if (!priceId) {
      throw new BadRequestException({
        code: 'plan_price_not_configured',
        message: yearly
          ? 'El plan no tiene un Stripe price anual configurado'
          : 'El plan no tiene un Stripe price configurado',
      });
    }

    // Pagar el plan que ya tiene vale aunque no quepa en él: conserva lo que
    // tiene y solo no puede crecer.
    await this.assertFitsPlan(args.tenantId, plan, yearly, currentSub?.planId === plan.id);
    const coupon = args.couponCode
      ? await this.stripeCouponFor(args.couponCode, args.tenantId, plan, yearly)
      : null;

    // Sin razón social, NIF válido y domicilio, la factura saldría sin ellos.
    await assertTenantFiscalData(this.admin, args.tenantId);
    // Antes de la primera llamada a Stripe.
    this.assertStripeAvailable();

    // Solo un pago abierto a la vez: el anterior (otra pestaña, volver atrás) se
    // caduca antes de abrir otro, o se podrían completar los dos.
    const previousSessionId = currentSub?.stripeCheckoutSessionId ?? null;
    if (previousSessionId) await this.closeCheckoutSession(args.tenantId, previousSessionId);

    // Obtener o crear el Stripe Customer.
    const stripeCustomerId = await this.getOrCreateStripeCustomer({
      tenantId: args.tenantId,
      tenantName: tenant.name,
      billingEmail: tenant.billingEmail,
    });

    // Precios +IVA: Stripe suma el IVA con un tipo impositivo (sin él cobraría
    // el precio de lista y el IVA saldría de nuestro bolsillo).
    const taxRateId = await this.stripeTaxRateIfExclusive();

    let session: CheckoutSession;
    try {
      session = await this.stripe.checkout.sessions.create({
        mode: 'subscription',
        // Solo tarjeta: la domiciliación SEPA de la cuota se cobra por el
        // módulo `platform-sepa` (remesa pain.008 directa a la cuenta de la
        // plataforma, sin comisión de Stripe), no por el `sepa_debit` de
        // Stripe Checkout — un único camino de domiciliación en toda la app
        // (ver billing-saas.service.ts `setBillingMode`).
        payment_method_types: ['card'],
        customer: stripeCustomerId,
        line_items: [
          await this.checkoutPlanLine(priceId, plan, yearly, samePlan ? currentSub : null),
          // Plan por trastero: los que pasan de los incluidos, ya en el primer pago,
          // al precio congelado en su suscripción si conserva el plan (decisión 14).
          ...(await this.addons.extraUnitsCheckoutLine(
            args.tenantId,
            plan.includedUnits,
            samePlan && currentSub?.extraUnitPrice != null
              ? Number(currentSub.extraUnitPrice)
              : null,
          )),
        ],
        ...(coupon ? { discounts: [{ coupon: coupon.stripeCouponId }] } : {}),
        success_url: args.successUrl,
        cancel_url: args.cancelUrl,
        client_reference_id: args.tenantId,
        subscription_data: {
          ...(taxRateId ? { default_tax_rates: [taxRateId] } : {}),
          metadata: {
            tenantId: args.tenantId,
            planId: plan.id,
            planSlug: plan.slug,
            billingCycle: yearly ? 'yearly' : 'monthly',
            ...(coupon ? { couponId: coupon.couponId } : {}),
          },
        },
        metadata: {
          tenantId: args.tenantId,
          planId: plan.id,
        },
      });
    } catch (err) {
      this.logger.error(
        `Stripe checkout.sessions.create fallo para tenant ${args.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'No se pudo crear la sesion de checkout',
      });
    }

    if (!session.url) {
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'Stripe no devolvio URL de checkout',
      });
    }

    // La sesión se anota solo si nadie ha abierto otra mientras tanto: dos
    // peticiones a la vez no dejan dos pagos abiertos (la que pierde no llega a
    // recibir la dirección de su pago).
    const noted = await this.admin.tenantSubscription.updateMany({
      where: { tenantId: args.tenantId, stripeCheckoutSessionId: previousSessionId },
      data: { stripeCheckoutSessionId: session.id },
    });
    if (noted.count === 0) {
      await this.stripe.checkout.sessions
        .expire(session.id)
        .catch((err: unknown) =>
          this.logger.warn(`No se pudo caducar el Checkout ${session.id}: ${String(err)}`),
        );
      throw new ConflictException({
        code: 'checkout_in_progress',
        message:
          'Ya se está abriendo el pago en otra ventana. Termínalo allí o vuelve a intentarlo.',
      });
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'saas_billing.checkout_started',
      entityType: 'TenantSubscription',
      entityId: null,
      changes: {
        planId: plan.id,
        planSlug: plan.slug,
        stripeSessionId: session.id,
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return { url: session.url };
  }

  /**
   * Deja sin efecto una sesión de Checkout anterior. Si ya se pagó y su
   * suscripción sigue viva (el aviso de Stripe aún no ha llegado), no se abre
   * otro pago. Si Stripe no responde, tampoco: podrían pagarse los dos.
   */
  private async closeCheckoutSession(tenantId: string, sessionId: string): Promise<void> {
    let paid = false;
    try {
      const previous = await this.stripe.checkout.sessions.retrieve(sessionId);
      if (previous.status === 'open') {
        await this.stripe.checkout.sessions.expire(sessionId);
      } else if (previous.status === 'complete' && previous.subscription) {
        paid = await this.stripeSubscriptionIsLive(
          typeof previous.subscription === 'string'
            ? previous.subscription
            : previous.subscription.id,
        );
      }
    } catch (err) {
      // Una sesión que Stripe ya no conoce no se puede pagar.
      if ((err as { code?: string }).code === 'resource_missing') return;
      this.logger.error(
        `No se pudo cerrar el Checkout anterior ${sessionId} (tenant ${tenantId}): ${String(err)}`,
      );
      throw new BadGatewayException({
        code: 'stripe_api_error',
        message:
          'No hemos podido cerrar el pago que tenías abierto, y no abrimos otro para no cobrarte dos veces. Vuelve a intentarlo en un momento.',
      });
    }
    if (paid) {
      throw new BadRequestException({
        code: 'already_subscribed',
        message:
          'Ya has completado el pago de tu suscripción. En unos minutos la verás activa; no hace falta pagar otra vez.',
      });
    }
  }

  /** ¿Sigue viva en Stripe? Lanza si Stripe no responde: no se da por terminada. */
  private async stripeSubscriptionIsLive(stripeSubscriptionId: string): Promise<boolean> {
    try {
      const sub = await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
      return isLiveStripeStatus(sub.status);
    } catch (err) {
      if ((err as { code?: string }).code === 'resource_missing') return false;
      throw err;
    }
  }

  /**
   * Crea una sesion del Stripe Billing Portal para que el owner gestione
   * la suscripcion (cancelar, cambiar tarjeta, ver facturas).
   */
  async createPortalSession(args: {
    tenantId: string;
    userId: string;
    returnUrl: string;
    meta: RequestMeta;
  }): Promise<BillingSessionResponseDto> {
    const sub = await this.prisma.withTenant(
      (tx) => tx.tenantSubscription.findUnique({ where: { tenantId: args.tenantId } }),
      args.tenantId,
    );
    if (!sub || !sub.stripeCustomerId) {
      throw new BadRequestException({
        code: 'no_stripe_customer',
        message: 'El tenant todavia no esta vinculado a Stripe. Inicia primero un checkout.',
      });
    }
    this.assertStripeAvailable();

    let session: BillingPortalSession;
    try {
      session = await this.stripe.billingPortal.sessions.create({
        customer: sub.stripeCustomerId,
        return_url: args.returnUrl,
      });
    } catch (err) {
      this.logger.error(
        `Stripe billingPortal.sessions.create fallo para tenant ${args.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'No se pudo abrir el portal de facturacion',
      });
    }

    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'saas_billing.portal_opened',
      entityType: 'TenantSubscription',
      entityId: sub.id,
      changes: { stripeCustomerId: sub.stripeCustomerId },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });

    return { url: session.url };
  }

  /**
   * Cambio de plan self-service (upgrade/downgrade) del propio tenant. Si tiene
   * suscripción Stripe, actualiza el price item existente con proration (Stripe
   * cobra/acredita la diferencia); NO crea una suscripción nueva. Actualiza el
   * `planId` en BD directamente (el webhook `subscription.updated` no trae el
   * plan). Un tenant de pago manual no puede cambiar solo → contacta con soporte.
   */
  /** Tras cambiar de plan (también desde el panel admin): extras que sobran y trasteros de más. */
  async reconcileAddonsAfterPlanChange(tenantId: string): Promise<string[]> {
    const removed = await this.addons.reconcileAfterPlanChange(tenantId);
    // Un cupón asignado que no vale para el plan nuevo deja de aplicarse.
    await this.coupons
      .reconcileAfterPlanChange(tenantId)
      .catch((err: unknown) =>
        this.logger.warn(`[cupones] tras el cambio de plan de ${tenantId}: ${String(err)}`),
      );
    return removed;
  }

  /**
   * Un plan más pequeño solo si lo que ya tiene cabe (con sus extras de
   * capacidad que sigan valiendo): nunca se borra nada al cambiar de plan.
   */
  async assertFitsPlan(
    tenantId: string,
    plan: {
      includedUnits?: number | null;
      slug: string;
      maxUnits: number | null;
      maxFacilities: number | null;
      maxUsers: number | null;
    },
    yearly = false,
    samePlan = false,
  ): Promise<void> {
    if (yearly && plan.includedUnits != null) {
      throw new BadRequestException({
        code: 'yearly_not_available',
        message: 'Este plan se paga por trastero cada mes: no tiene pago anual.',
      });
    }
    if (samePlan) return;
    const [units, facilities, users, invites, addons] = await Promise.all([
      billableUnits(this.admin, tenantId),
      this.admin.facility.count({ where: { tenantId, deletedAt: null } }),
      this.admin.user.count({ where: { tenantId, isActive: true } }),
      this.admin.invitation.count({
        where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      }),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { tenantId, suspendedAt: null },
        select: {
          quantity: true,
          addon: {
            select: {
              planSlugs: true,
              grantsUnits: true,
              grantsFacilities: true,
              grantsUsers: true,
            },
          },
        },
      }),
    ]);
    const kept = addons.filter((a) => addonFitsPlan(a.addon, plan.slug));
    const grant = (k: 'grantsUnits' | 'grantsFacilities' | 'grantsUsers') =>
      kept.reduce((s, a) => s + (a.addon[k] ?? 0) * a.quantity, 0);
    const over: string[] = [];
    if (plan.maxUnits != null && units > plan.maxUnits + grant('grantsUnits')) {
      over.push(`${units} trasteros (máximo ${plan.maxUnits + grant('grantsUnits')})`);
    }
    if (plan.maxFacilities != null && facilities > plan.maxFacilities + grant('grantsFacilities')) {
      over.push(`${facilities} locales (máximo ${plan.maxFacilities + grant('grantsFacilities')})`);
    }
    if (plan.maxUsers != null && users + invites > plan.maxUsers + grant('grantsUsers')) {
      over.push(`${users + invites} usuarios (máximo ${plan.maxUsers + grant('grantsUsers')})`);
    }
    if (over.length > 0) {
      throw new BadRequestException({
        code: 'plan_limits_exceeded',
        message: `Para pasar a este plan tienes que quedarte dentro de sus límites: ${over.join(', ')}.`,
        details: { over },
      });
    }
  }

  async changePlanSelfService(args: {
    tenantId: string;
    userId: string;
    planId: string;
    billingCycle?: BillingCycle | undefined;
    couponCode?: string | null;
    meta: RequestMeta;
  }): Promise<TenantSubscriptionDto> {
    await this.assertNotExempt(args.tenantId);
    const [sub, plan] = await Promise.all([
      this.admin.tenantSubscription.findUnique({ where: { tenantId: args.tenantId } }),
      this.admin.subscriptionPlan.findUnique({ where: { id: args.planId } }),
    ]);
    if (!sub) {
      throw new NotFoundException({ code: 'no_subscription', message: 'Sin suscripción' });
    }
    // Un plan oculto lo puede seguir usando quien ya lo tiene (p. ej. para
    // pasar de mensual a anual), como en el Checkout.
    if (
      !plan ||
      !plan.isActive ||
      (!plan.isPublic &&
        plan.id !== sub.planId &&
        !(await this.planOfferedTo(args.tenantId, plan.id)))
    ) {
      throw new BadRequestException({ code: 'plan_not_available', message: 'Plan no disponible' });
    }
    // Periodicidad que paga hoy por Stripe (la guardada).
    const currentCycle: BillingCycle | null = sub.stripeSubscriptionId
      ? sub.billingCycle === 'yearly'
        ? 'yearly'
        : 'monthly'
      : null;
    // Mismo plan: solo se admite para pasar de mensual a anual o al revés.
    const cycleOnly = plan.id === sub.planId;
    if (cycleOnly && (!args.billingCycle || args.billingCycle === currentCycle)) {
      throw new BadRequestException({ code: 'already_on_plan', message: 'Ya estás en ese plan' });
    }
    if (!sub.stripeSubscriptionId) {
      throw new BadRequestException({
        code: 'manual_plan_change',
        message: cycleOnly
          ? 'Tu cuota no se cobra con Stripe. Para pasar a pago anual o mensual, escríbenos desde Soporte.'
          : 'Tu suscripción es de pago manual. Contacta con soporte para cambiar de plan.',
      });
    }
    // Sin periodicidad elegida conserva la que paga hoy (un anual sigue anual).
    const cycle: BillingCycle = args.billingCycle ?? currentCycle ?? 'monthly';
    if (cycleOnly) {
      return this.changeBillingCycle({
        tenantId: args.tenantId,
        userId: args.userId,
        subscriptionId: sub.id,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        plan,
        from: currentCycle ?? 'monthly',
        to: cycle,
        meta: args.meta,
      });
    }
    await this.assertFitsPlan(args.tenantId, plan, cycle === 'yearly');
    const coupon = args.couponCode
      ? await this.stripeCouponFor(args.couponCode, args.tenantId, plan, cycle === 'yearly')
      : null;
    await this.swapStripePlan({
      tenantId: args.tenantId,
      stripeSubscriptionId: sub.stripeSubscriptionId,
      currentPlanId: sub.planId,
      plan,
      billingCycle: args.billingCycle ?? 'current',
    });
    const previousPlanId = sub.planId;
    let couponApplied: boolean | undefined;
    if (coupon) {
      couponApplied = false;
      try {
        // Un cupón por suscripción: el nuevo sustituye al que tuviera (antes se
        // sumaban y cambiando de plan dos veces se acumulaban descuentos).
        await this.stripe.subscriptions.update(sub.stripeSubscriptionId, {
          discounts: [{ coupon: coupon.stripeCouponId }],
        });
        couponApplied = true;
        await this.coupons.assignToTenant(args.tenantId, coupon.code, {
          source: 'stripe',
          planId: plan.id,
          startsAt: new Date(),
        });
      } catch (err) {
        this.logger.warn(
          `No se pudo aplicar el cupón al cambiar de plan (tenant ${args.tenantId}): ${String(err)}`,
        );
      }
    }

    // El webhook `subscription.updated` no trae el planId → lo fijamos aquí.
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: { planId: plan.id },
    });
    // Extras que el plan nuevo ya incluye o no admite, y trasteros de más.
    await this.addons.reconcileAfterPlanChange(args.tenantId);
    // Un cupón asignado que no vale para el plan nuevo deja de aplicarse.
    if (!couponApplied) await this.coupons.reconcileAfterPlanChange(args.tenantId);
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'saas_billing.plan_changed',
      entityType: 'TenantSubscription',
      entityId: sub.id,
      changes: { from: previousPlanId, to: plan.id, toSlug: plan.slug, self: true },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    await this.acceptQuoteOffers(args.tenantId);

    const result = await this.getCurrentSubscription(args.tenantId);
    return couponApplied === undefined ? result : { ...result, couponApplied };
  }

  /**
   * Pasa la suscripción de Stripe de mensual a anual (o al revés) sin cambiar
   * de plan: intercambia el precio de la línea del plan con prorrateo. Al pasar
   * a anual, Stripe cobra el año descontando lo que queda del mes pagado.
   */
  private async changeBillingCycle(args: {
    tenantId: string;
    userId: string;
    subscriptionId: string;
    stripeSubscriptionId: string;
    plan: {
      id: string;
      slug: string;
      stripePriceId: string | null;
      stripePriceIdYearly: string | null;
      includedUnits: number | null;
      maxUnits: number | null;
      maxFacilities: number | null;
      maxUsers: number | null;
    };
    from: BillingCycle;
    to: BillingCycle;
    meta: RequestMeta;
  }): Promise<TenantSubscriptionDto> {
    await this.assertFitsPlan(args.tenantId, args.plan, args.to === 'yearly', true);
    await this.swapStripePlan({
      tenantId: args.tenantId,
      stripeSubscriptionId: args.stripeSubscriptionId,
      currentPlanId: args.plan.id,
      plan: args.plan,
      billingCycle: args.to,
    });
    // Stripe ya cobra con el otro ciclo: se guarda (el aviso de Stripe lo confirma).
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: { billingCycle: args.to },
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'saas_billing.billing_cycle_changed',
      entityType: 'TenantSubscription',
      entityId: args.subscriptionId,
      changes: { from: args.from, to: args.to, planSlug: args.plan.slug, self: true },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    const result = await this.getCurrentSubscription(args.tenantId);
    // El periodo nuevo llega con el aviso de Stripe; mientras, se enseña la elegida.
    return { ...result, billingCycle: args.to };
  }

  /** ¿Tiene el tenant una propuesta abierta (sin caducar) con ese plan? */
  private async planOfferedTo(tenantId: string, planId: string): Promise<boolean> {
    const n = await this.admin.platformQuoteOffer.count({
      where: {
        tenantId,
        planId,
        // `accepting`: la está aceptando ahora (desde el botón de Suscripción).
        status: { in: ['sent', 'accepting'] },
        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
      },
    });
    return n > 0;
  }

  /**
   * Cambia el plan de la suscripción de Stripe: intercambia SOLO la línea del
   * plan (no los extras), con prorrateo (Stripe cobra o abona la diferencia en
   * la próxima factura), y deja el plan nuevo en los metadatos. `billingCycle`
   * 'current' mantiene la periodicidad que paga hoy. Lanza si Stripe falla:
   * quien llama no debe cambiar el plan en la BD.
   */
  async swapStripePlan(args: {
    tenantId: string;
    stripeSubscriptionId: string;
    currentPlanId: string;
    plan: {
      id: string;
      slug: string;
      stripePriceId: string | null;
      stripePriceIdYearly: string | null;
    };
    billingCycle: BillingCycle | 'current';
  }): Promise<void> {
    const { plan } = args;
    // Con la periodicidad elegida, el precio se comprueba antes de llamar a Stripe.
    if (args.billingCycle !== 'current') {
      const wanted = args.billingCycle === 'yearly' ? plan.stripePriceIdYearly : plan.stripePriceId;
      if (!wanted) {
        throw new BadRequestException({
          code: 'plan_not_available',
          message:
            args.billingCycle === 'yearly'
              ? 'El plan no tiene un precio anual configurado en Stripe'
              : 'El plan no tiene un precio configurado en Stripe',
        });
      }
    }
    // Precio de Stripe del plan ACTUAL: identifica cuál de los subscription items
    // es el del plan (no un add-on) para intercambiar SOLO ese. Con add-ons en
    // modo Stripe hay varios items; `items.data[0]` ya no es necesariamente el plan.
    const currentPlan = await this.admin.subscriptionPlan.findUnique({
      where: { id: args.currentPlanId },
      select: { stripePriceId: true, stripePriceIdYearly: true },
    });
    let stripeSub: Awaited<ReturnType<StripeClient['subscriptions']['retrieve']>>;
    try {
      stripeSub = await this.stripe.subscriptions.retrieve(args.stripeSubscriptionId);
    } catch (err) {
      this.logger.error(
        `Stripe subscriptions.retrieve falló para tenant ${args.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'No se pudo leer la suscripción en Stripe',
      });
    }
    const items = stripeSub.items.data;
    const currentPrices = [currentPlan?.stripePriceId, currentPlan?.stripePriceIdYearly].filter(
      (p): p is string => !!p,
    );
    // El item del plan = el que casa con un price del plan actual; si no se
    // resuelve, el que NO es un add-on (metadata.kind !== 'addon'); último recurso, el primero.
    const planItem =
      items.find((i) => !!i.price?.id && currentPrices.includes(i.price.id)) ??
      items.find((i) => i.metadata?.kind !== 'addon') ??
      items[0];
    if (!planItem?.id) {
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'La suscripción de Stripe no tiene líneas',
      });
    }
    // «La de hoy» es el ciclo guardado en la suscripción, no el que se deduce
    // del Price: si el Price del plan se cambió, el de la línea ya no casa y un
    // anual pasaba a mensual sin pedirlo. Un plan sin precio anual en Stripe no
    // admite anual: pasa a mensual.
    let yearly: boolean;
    if (args.billingCycle === 'current') {
      const stored = await this.admin.tenantSubscription.findUnique({
        where: { tenantId: args.tenantId },
        select: { billingCycle: true },
      });
      yearly = stored?.billingCycle === 'yearly' && !!plan.stripePriceIdYearly;
    } else {
      yearly = args.billingCycle === 'yearly';
    }
    const newPriceId = yearly ? plan.stripePriceIdYearly : plan.stripePriceId;
    if (!newPriceId) {
      throw new BadRequestException({
        code: 'plan_not_available',
        message: yearly
          ? 'El plan no tiene un precio anual configurado en Stripe'
          : 'El plan no tiene un precio configurado en Stripe',
      });
    }
    try {
      await this.stripe.subscriptions.update(args.stripeSubscriptionId, {
        items: [{ id: planItem.id, price: newPriceId }],
        proration_behavior: 'create_prorations',
        // Los metadatos quedan con el plan nuevo (Stripe los mezcla con los que hay).
        metadata: {
          planId: plan.id,
          planSlug: plan.slug,
          billingCycle: yearly ? 'yearly' : 'monthly',
        },
      });
    } catch (err) {
      this.logger.error(
        `Stripe subscriptions.update falló para tenant ${args.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'No se pudo cambiar el plan en Stripe',
      });
    }
  }

  /**
   * Aviso `customer.subscription.{created,updated,deleted}`. Stripe no garantiza
   * el orden de entrega (y un aviso que falla se repite más tarde), así que el
   * aviso solo dice «esta suscripción ha cambiado»: lo que se guarda es su
   * estado de ahora, leído de Stripe.
   *
   * Cada tratamiento coge un número antes de leer y solo escribe si sigue siendo
   * el último: dos avisos a la vez no dejan lo leído primero encima de lo nuevo.
   * El que se queda atrás vuelve a leer (el otro puede ser de otra suscripción).
   */
  async handleStripeSubscriptionEvent(sub: StripeSubscriptionLike): Promise<void> {
    const args = subscriptionSyncArgs(sub);
    // Sin Stripe configurado (desarrollo) no hay de dónde leer.
    if (!this.stripeConfigured()) return this.syncSubscriptionFromStripe(args);
    const tenantId = await this.resolveTenantId(args);
    if (!tenantId) return this.syncSubscriptionFromStripe(args); // avisa al super admin

    for (let attempt = 1; ; attempt += 1) {
      const [taken] = await this.admin.tenantSubscription.updateManyAndReturn({
        where: { tenantId },
        data: { stripeSyncTicket: { increment: 1 } },
        select: { stripeSyncTicket: true },
      });
      let fresh: StripeSubscriptionLike;
      try {
        fresh = await this.stripe.subscriptions.retrieve(args.stripeSubscriptionId);
      } catch (err) {
        if ((err as { code?: string }).code === 'resource_missing') {
          this.logger.error(
            `Aviso de la suscripción ${args.stripeSubscriptionId} ignorado: Stripe no la conoce (tenant ${tenantId})`,
          );
          return;
        }
        throw err; // el aviso se libera y Stripe lo vuelve a mandar
      }
      try {
        await this.syncSubscriptionFromStripe({
          ...subscriptionSyncArgs(fresh),
          ...(taken ? { syncTicket: taken.stripeSyncTicket } : {}),
        });
        return;
      } catch (err) {
        // Tras varios intentos falla, y Stripe vuelve a mandar el aviso.
        if (!(err instanceof StaleStripeSyncError) || attempt >= 5) throw err;
      }
    }
  }

  /**
   * Sincroniza el estado de la suscripcion local con el de una suscripción de
   * Stripe (ver `handleStripeSubscriptionEvent`).
   *
   * No requiere tenant context: resolvemos el tenant via:
   *   1. `metadata.tenantId` del objeto Stripe (lo seteamos al crear el
   *      Checkout y el SetupIntent del SaaS).
   *   2. fallback por `stripe_customer_id` / `stripe_subscription_id` en BD.
   */
  async syncSubscriptionFromStripe(args: {
    stripeSubscriptionId: string;
    stripeCustomerId: string;
    tenantIdHint: string | null;
    status: string;
    currentPeriodStart: number;
    currentPeriodEnd: number;
    cancelAtPeriodEnd: boolean;
    planIdHint?: string | null;
    couponIdHint?: string | null;
    /** Ciclo que pusimos en los metadatos de la suscripción de Stripe. */
    billingCycleHint?: string | null;
    /** Número del tratamiento: solo escribe si sigue siendo el último. */
    syncTicket?: number;
  }): Promise<void> {
    // Resolver tenantId.
    const tenantId = await this.resolveTenantId({
      tenantIdHint: args.tenantIdHint,
      stripeSubscriptionId: args.stripeSubscriptionId,
      stripeCustomerId: args.stripeCustomerId,
    });
    if (!tenantId) {
      this.logger.warn(
        `Webhook saas billing recibido sin tenantId resoluble (subId=${args.stripeSubscriptionId})`,
      );
      // Divergencia Stripe↔BD: alerta al super admin (best-effort) en vez de
      // fallar en silencio (Stripe recibe 200 y no reintenta).
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_billing.unresolved_webhook',
            title: 'Webhook de facturación sin tenant',
            body: `No se pudo resolver el tenant de un webhook de Stripe (sub ${args.stripeSubscriptionId}, customer ${args.stripeCustomerId}). Revisa la suscripción manualmente.`,
            link: '/admin/tenants',
          },
        })
        .catch(() => undefined);
      return;
    }

    const newStatus = mapStripeStatus(args.status);
    const periodStart = new Date(args.currentPeriodStart * 1000);
    const stripePeriodEnd = new Date(args.currentPeriodEnd * 1000);

    // El crédito de pagos manuales (acumulador permanente) se SUMA al periodo
    // que dicta Stripe: el periodo efectivo = fecha de Stripe + días manuales.
    // Así un pago manual no se pisa con el siguiente cobro de Stripe.
    const current = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        manualExtensionDays: true,
        stripeSubscriptionId: true,
        status: true,
        billingMode: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
      },
    });
    // Aviso de una suscripción que ya no es la nuestra y está terminada (p. ej.
    // la que se canceló al pasar el tenant a pago manual o SEPA, o una anterior
    // sustituida por otro Checkout): no toca nada. Antes volvía a escribir sus
    // datos y dejaba al tenant otra vez «en Stripe», cancelado.
    if (
      current?.stripeSubscriptionId !== args.stripeSubscriptionId &&
      TERMINAL_STRIPE_STATUSES.has(args.status)
    ) {
      this.logger.log(
        `Webhook de la suscripción ${args.stripeSubscriptionId} ignorado: ya no es la del tenant ${tenantId} (${args.status})`,
      );
      return;
    }
    // Fin de la suscripción vigente (el tenant la canceló en el portal de
    // Stripe, o Stripe la dio por perdida tras los reintentos): deja de ser de
    // Stripe y baja al plan Free. Antes quedaba «cancelada» con su id puesto y
    // ningún control la tocaba: el tenant seguía con su plan sin pagar.
    if (TERMINAL_STRIPE_STATUSES.has(args.status)) {
      // Si tenía otra viva (un pago duplicado del que se ha cancelado esta), esa
      // pasa a ser la suya: la sigue pagando.
      const other = await this.otherLiveSubscription(args);
      if (other) {
        await this.syncSubscriptionFromStripe({
          ...subscriptionSyncArgs(other),
          ...(args.syncTicket !== undefined ? { syncTicket: args.syncTicket } : {}),
        });
        return;
      }
      await this.endStripeSubscription(
        tenantId,
        args.stripeSubscriptionId,
        args.status,
        args.syncTicket,
      );
      return;
    }
    // Una suscripción distinta de la guardada: si la guardada sigue viva, no la
    // pisa (las dos cobran: lo decide el super admin en Stripe).
    const replaced =
      current?.stripeSubscriptionId && current.stripeSubscriptionId !== args.stripeSubscriptionId
        ? current.stripeSubscriptionId
        : null;
    if (replaced) {
      const keepsCharging = this.stripeConfigured()
        ? await this.stripeSubscriptionIsLive(replaced)
        : current?.status !== 'cancelled' && current?.status !== 'expired';
      if (keepsCharging) {
        // Una con el primer pago a medias aún no cobra nada.
        if (isLiveStripeStatus(args.status)) {
          await this.warnDuplicateSubscription(tenantId, replaced, args.stripeSubscriptionId);
        }
        return;
      }
    }
    const manualDays = current?.manualExtensionDays ?? 0;
    // El plan de los metadatos de Stripe solo vale para una suscripción NUEVA
    // (la del Checkout). En la que ya tenemos, el plan lo lleva la BD: un cambio
    // de plan (desde el panel o por el admin) no toca esos metadatos y el
    // siguiente `subscription.updated` lo devolvía al plan del Checkout.
    const applyPlanHint =
      !!args.planIdHint && current?.stripeSubscriptionId !== args.stripeSubscriptionId;
    const periodEnd = manualDays > 0 ? addDays(stripePeriodEnd, manualDays) : stripePeriodEnd;

    // Bypass RLS: este flujo nace de webhook publico, sin contexto de tenant
    // del lado HTTP. La tabla `tenant_subscriptions` lleva RLS pero el cliente
    // admin es owner y la salta. Es legitimo aqui.
    // Un cobro aún sin completar (`incomplete`, el primer pago del Checkout en
    // curso) no cambia el estado: no debe dejar la cuenta en solo lectura.
    // Un contracargo perdido deja la cuota en impago (`past_due`), pero la
    // suscripción de Stripe sigue «activa»: su siguiente aviso no puede darla
    // por pagada mientras no entre un cobro posterior al contracargo.
    const lostDisputeOpen =
      newStatus === 'active' ? await this.hasOpenLostDispute(tenantId) : false;
    const keepStatus = args.status === 'incomplete' || lostDisputeOpen;
    const update = this.admin.tenantSubscription.update({
      where: { tenantId, ...ticketGuard(args.syncTicket) },
      data: {
        ...(keepStatus ? {} : { status: newStatus }),
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: args.cancelAtPeriodEnd,
        stripeSubscriptionId: args.stripeSubscriptionId,
        stripeCustomerId: args.stripeCustomerId,
        // Ciclo: el de los metadatos o, si no, el del periodo que fija Stripe
        // (sin los días de crédito de los pagos a mano), que sí es un mes o un año.
        billingCycle:
          args.billingCycleHint === 'yearly' || args.billingCycleHint === 'monthly'
            ? args.billingCycleHint
            : billingCycleFromPeriod(periodStart, stripePeriodEnd),
        // El webhook es la única vía legítima para llegar a 'stripe': aquí
        // se confirma que Stripe procesó de verdad la suscripción (no se
        // puede alcanzar este modo desde `setBillingMode`, ver más abajo).
        billingMode: 'stripe',
        ...(applyPlanHint && args.planIdHint ? { planId: args.planIdHint } : {}),
      },
    });
    const [updated] = await this.admin
      .$transaction([
        update,
        // Los extras que iban como líneas de la suscripción sustituida ya no los
        // cobra nadie: vuelven al cobro a mano desde donde estaban pagados.
        ...(replaced && current ? this.detachStripeAddons(tenantId, paidUntilOf(current)) : []),
      ])
      .catch(rethrowStaleSync(args.syncTicket));

    // Suscripción nueva del Checkout: anota el cupón que llevaba y da por
    // aceptada la propuesta de cuota de ese plan.
    if (applyPlanHint) {
      if (args.couponIdHint) {
        // El cupón del Checkout queda asignado a la suscripción (un canje; los
        // dos avisos de Stripe que llegan a la vez no cuentan dos).
        const coupon = await this.admin.platformCoupon.findUnique({
          where: { id: args.couponIdHint },
          select: { code: true },
        });
        if (coupon) {
          await this.coupons
            .assignToTenant(tenantId, coupon.code, { source: 'stripe', startsAt: periodStart })
            .catch((err: unknown) =>
              this.logger.warn(
                `[cupones] no se pudo asignar el cupón del Checkout a ${tenantId}: ${String(err)}`,
              ),
            );
        }
      }
      await this.acceptQuoteOffers(tenantId);
      // Plan nuevo: fuera los extras que ya incluye o no admite, y los trasteros
      // de más (plan por trastero) quedan enlazados a la suscripción de Stripe.
      await this.addons
        .reconcileAfterPlanChange(tenantId)
        .catch((err: unknown) =>
          this.logger.warn(`[planes] extras tras el Checkout (${tenantId}): ${String(err)}`),
        );
    }

    // Si Stripe reporta la suscripción activa (el tenant se suscribió y pagó),
    // el tenant pasa a `active`: sale del dunning (`suspended`) Y del periodo de
    // prueba (`trial`) — al pagar de verdad ya no es un trial.
    if (newStatus === 'active' && !lostDisputeOpen) {
      const leftTrial = await this.admin.tenant.updateMany({
        where: { id: tenantId, status: 'trial' },
        // Sin la fecha de fin de prueba: «Reactivar» la usa para decidir si
        // vuelve a prueba, y un tenant que ya pagó no vuelve a ella.
        data: { status: 'active', trialEndsAt: null },
      });
      // Los extras a mano contratados en la prueba (o en el solo lectura)
      // empiezan a cobrarse con el plan, también si venía del solo lectura.
      if (leftTrial.count > 0 || current?.status === 'trial' || current?.status === 'expired') {
        // Mejora 6: con la cuota en Stripe, sus extras pasan a ser líneas de la
        // suscripción; lo que Stripe no acepte se cobra a mano desde aquí.
        await this.addons
          .attachPendingToStripe(tenantId, periodStart)
          .catch((err: unknown) =>
            this.logger.warn(`[extras] a Stripe tras la prueba (${tenantId}): ${String(err)}`),
          );
        await startAddonCharges(this.admin, tenantId, periodStart);
      }
      // Solo levanta la suspensión por impago; una suspensión a mano por otro
      // motivo la quita el super admin.
      await this.admin.tenant.updateMany({
        where: { id: tenantId, ...SUSPENDED_FOR_NONPAYMENT },
        data: { status: 'active', trialEndsAt: null, churnReason: null, canceledAt: null },
      });
    }

    await this.audit.write({
      tenantId,
      userId: null,
      action: 'saas_billing.subscription_updated',
      entityType: 'TenantSubscription',
      entityId: updated.id,
      changes: {
        status: newStatus,
        cancelAtPeriodEnd: args.cancelAtPeriodEnd,
        stripeSubscriptionId: args.stripeSubscriptionId,
        currentPeriodEnd: periodEnd.toISOString(),
        ...(replaced ? { replacedStripeSubscriptionId: replaced } : {}),
      },
      ipAddress: null,
      userAgent: null,
    });
  }

  /** Otra suscripción viva del mismo cliente de Stripe (mejor si está al día). */
  private async otherLiveSubscription(args: {
    stripeSubscriptionId: string;
    stripeCustomerId: string;
  }): Promise<StripeSubscriptionLike | null> {
    if (!this.stripeConfigured() || !args.stripeCustomerId) return null;
    const list = await this.stripe.subscriptions.list({
      customer: args.stripeCustomerId,
      limit: 100,
    });
    const live = list.data.filter(
      (s) => s.id !== args.stripeSubscriptionId && isLiveStripeStatus(s.status),
    );
    return live.find((s) => s.status === 'active') ?? live[0] ?? null;
  }

  /**
   * Dos suscripciones vivas en Stripe cobran las dos. No se cancela ninguna
   * sola: el super admin decide cuál sobra (se le recuerda cada semana mientras
   * sigan llegando avisos de la segunda).
   */
  private async warnDuplicateSubscription(
    tenantId: string,
    kept: string,
    extra: string,
  ): Promise<void> {
    this.logger.error(
      `Tenant ${tenantId} con dos suscripciones vivas en Stripe: ${kept} (la guardada) y ${extra}`,
    );
    const type = 'saas_billing.duplicate_subscription';
    if (!(await claimAlert(this.admin, type, extra, 7 * 24 * 60))) return;
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    await this.admin.superAdminNotification.create({
      data: {
        type,
        title: 'Un tenant tiene dos suscripciones en Stripe',
        body: `Stripe está cobrando dos suscripciones a ${tenant?.name ?? 'un tenant'}: ${kept} (la que usa TrasterOS) y ${extra}. Cancela en Stripe la que sobre y devuelve lo que haya cobrado de más.`,
        link: `/admin/tenants/${tenantId}`,
      },
    });
  }

  /**
   * La suscripción de Stripe del tenant ha terminado: se desvincula (el cliente
   * de Stripe se conserva para que pueda volver a suscribirse) y baja al plan
   * Free, activo. Una prueba que nunca llegó a pagar (el primer cobro del
   * Checkout caducó) sigue en prueba con su plan.
   */
  private async endStripeSubscription(
    tenantId: string,
    stripeSubscriptionId: string,
    stripeStatus: string,
    syncTicket?: number,
  ): Promise<void> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true },
    });
    const stillTrial = tenant?.status === 'trial';
    const current = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        status: true,
        billingMode: true,
        stripeSubscriptionId: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        manualExtensionDays: true,
        cancelAtPeriodEnd: true,
      },
    });
    // Hasta dónde está pagado de verdad. Si la renovación falló, Stripe ya había
    // avanzado el periodo al que NO se cobró: lo pagado acaba donde empieza ese
    // periodo (antes se quedaba el fin del periodo impagado y un solo pago a
    // mano extendía desde ahí: un año de servicio por una mensualidad).
    const paidUntil = current ? paidUntilOf(current) : new Date();
    // Con tiempo pagado por delante (Stripe la terminó sin que el tenant pidiera
    // irse, p. ej. cancelada desde el panel de Stripe, o con crédito de pagos a
    // mano), sigue activa en pago a mano hasta ese día. Si la canceló él (al
    // final del periodo) o no le queda tiempo pagado, en solo lectura hasta que
    // vuelva a pagar.
    const status = stillTrial
      ? ('trial' as const)
      : paidUntil.getTime() > Date.now() && !current?.cancelAtPeriodEnd
        ? ('active' as const)
        : ('expired' as const);
    const operations = [
      this.admin.tenantSubscription.update({
        where: { tenantId, ...ticketGuard(syncTicket) },
        data: {
          stripeSubscriptionId: null,
          cancelAtPeriodEnd: false,
          billingMode: 'manual',
          manualExtensionDays: 0,
          status,
          ...(current && paidUntil.getTime() !== current.currentPeriodEnd.getTime()
            ? { currentPeriodEnd: paidUntil, currentPeriodStart: paidUntil }
            : {}),
        },
      }),
      // Los extras que iban en la suscripción terminada pasan a cobro manual.
      ...this.detachStripeAddons(tenantId, paidUntil),
    ] as const;
    const [updated] = await this.admin
      .$transaction([...operations])
      .catch(rethrowStaleSync(syncTicket));
    await this.audit.write({
      tenantId,
      userId: null,
      action: 'saas_billing.subscription_ended',
      entityType: 'TenantSubscription',
      entityId: updated.id,
      changes: {
        stripeSubscriptionId,
        stripeStatus,
        readOnly: status === 'expired',
        paidUntil: paidUntil.toISOString(),
      },
      ipAddress: null,
      userAgent: null,
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_billing.subscription_ended',
          title: 'Suscripción de Stripe terminada',
          body: stillTrial
            ? 'Un tenant en prueba no completó el primer pago de su suscripción; sigue en prueba.'
            : status === 'active'
              ? 'Un tenant ha terminado su suscripción de Stripe con tiempo pagado por delante: pasa a pago a mano hasta ese día.'
              : 'Un tenant ha terminado su suscripción de Stripe: conserva su plan en solo lectura hasta que vuelva a pagar.',
          link: `/admin/tenants/${tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  /**
   * Marca la suscripcion como pago fallido tras `invoice.payment_failed`.
   * No cambiamos status si Stripe no nos lo dice — solo loggeamos y
   * delegamos en `customer.subscription.updated` que llega justo despues.
   */
  // ---- Reembolsos y contracargos de los cobros de suscripción ----

  /**
   * Pago de suscripción al que corresponde un PaymentIntent de Stripe. Con la
   * API actual el cobro no lleva la factura: se busca por `invoicePayments`
   * (factura de Stripe → `externalId` del pago). null si no es de suscripción.
   */
  async findSubscriptionPaymentByIntent(intentId: string): Promise<{ id: string } | null> {
    if (!this.stripeConfigured()) return null;
    let invoiceId: string | null = null;
    try {
      const list = await this.stripe.invoicePayments.list({
        payment: { type: 'payment_intent', payment_intent: intentId },
        limit: 1,
      });
      const inv = list.data[0]?.invoice;
      invoiceId = typeof inv === 'string' ? inv : (inv?.id ?? null);
    } catch (err) {
      this.logger.warn(
        `No se pudo resolver la factura de Stripe del cobro ${intentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    if (!invoiceId) return null;
    return this.admin.tenantSubscriptionPayment.findFirst({
      where: { provider: 'stripe', externalId: invoiceId },
      select: { id: true },
    });
  }

  private stripeConfigured(): boolean {
    return this.stripeGateway.isConfigured();
  }

  /**
   * Sin Stripe configurado, el pago con tarjeta de la suscripción no está
   * disponible (antes el Checkout llamaba a Stripe con la clave de relleno y
   * respondía 500).
   */
  private assertStripeAvailable(): void {
    if (this.stripeConfigured()) return;
    throw new ServiceUnavailableException({
      code: 'payments_not_configured',
      message: 'El pago con tarjeta no está disponible ahora. Escríbenos desde Soporte.',
    });
  }

  /**
   * Reembolso de un cobro de suscripción hecho en Stripe (`charge.refunded`
   * trae el total devuelto acumulado). Se sincroniza por diferencia — reenviar
   * el aviso no abona dos veces — y la factura recibe su abono.
   */
  async syncSubscriptionRefund(
    paymentId: string,
    totalRefunded: number,
    reason = 'Reembolso de la suscripción',
  ): Promise<void> {
    const p = await this.admin.tenantSubscriptionPayment.findUnique({
      where: { id: paymentId },
      select: { amount: true, refundedAmount: true },
    });
    if (!p) return;
    const before = Number(p.refundedAmount);
    const target = Math.min(round2(totalRefunded), Number(p.amount));
    const delta = round2(target - before);
    if (delta <= 0) return;
    // Transición condicionada: dos avisos a la vez no abonan dos veces.
    const claimed = await this.admin.tenantSubscriptionPayment.updateMany({
      where: { id: paymentId, refundedAmount: before },
      data: {
        refundedAmount: target,
        refundedAt: new Date(),
        status: target >= Number(p.amount) ? 'refunded' : 'partially_refunded',
      },
    });
    if (claimed.count === 0) return;
    await this.platformInvoices.creditForPayment(paymentId, delta, reason);
  }

  /**
   * Contracargo abierto de un cobro de suscripción: se marca y se avisa al
   * super admin (aún no hay dinero devuelto; se abona si se pierde).
   */
  async markSubscriptionDisputed(paymentId: string, reason: string | null): Promise<void> {
    const r = await this.admin.tenantSubscriptionPayment.updateMany({
      where: { id: paymentId, disputedAt: null },
      data: { disputedAt: new Date(), disputeReason: reason },
    });
    if (r.count === 0) return;
    const p = await this.admin.tenantSubscriptionPayment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { tenant: { select: { name: true } } },
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_payment.disputed',
          title: `Contracargo de ${p.tenant.name}`,
          body: `El cobro de ${Number(p.amount).toFixed(2)} € de su suscripción tiene un contracargo abierto${reason ? ` (${reason})` : ''}. Respóndelo en Stripe.`,
          link: `/admin/tenants/${p.tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  /**
   * Contracargo resuelto: si se pierde, el dinero no vuelve → abono por el
   * importe disputado y la suscripción pasa a impagada. Si se gana, se limpia.
   */
  /**
   * Hay un contracargo perdido sin un cobro posterior: la cuota que se
   * devolvió sigue sin pagar (aunque Stripe diga que la suscripción está activa).
   */
  private async hasOpenLostDispute(tenantId: string): Promise<boolean> {
    const lost = await this.admin.tenantSubscriptionPayment.findFirst({
      where: {
        tenantId,
        disputedAt: { not: null },
        refundedAmount: { gt: 0 },
        refundedAt: { not: null },
      },
      orderBy: { refundedAt: 'desc' },
      select: { refundedAt: true },
    });
    if (!lost?.refundedAt) return false;
    const later = await this.admin.tenantSubscriptionPayment.count({
      where: { tenantId, status: 'paid', paidAt: { gt: lost.refundedAt } },
    });
    return later === 0;
  }

  /**
   * Un cobro de Stripe posterior a un contracargo perdido salda ese impago: la
   * cuota vuelve a `active` (el aviso de la suscripción no lo hacía mientras
   * el contracargo seguía abierto). Solo en ese caso.
   */
  private async clearLostDisputeDebt(tenantId: string): Promise<void> {
    const hadLost = await this.admin.tenantSubscriptionPayment.count({
      where: { tenantId, disputedAt: { not: null }, refundedAmount: { gt: 0 } },
    });
    if (hadLost === 0 || (await this.hasOpenLostDispute(tenantId))) return;
    await this.admin.tenantSubscription.updateMany({
      where: { tenantId, status: 'past_due', billingMode: 'stripe' },
      data: { status: 'active' },
    });
  }

  async closeSubscriptionDispute(paymentId: string, lost: boolean, amount: number): Promise<void> {
    if (!lost) {
      await this.admin.tenantSubscriptionPayment.updateMany({
        where: { id: paymentId },
        data: { disputedAt: null, disputeReason: null },
      });
      return;
    }
    const p = await this.admin.tenantSubscriptionPayment.findUnique({
      where: { id: paymentId },
      select: { refundedAmount: true, tenantId: true },
    });
    if (!p) return;
    await this.syncSubscriptionRefund(
      paymentId,
      Number(p.refundedAmount) + amount,
      'Contracargo perdido',
    );
    await this.admin.tenantSubscription.updateMany({
      where: { tenantId: p.tenantId, status: 'active' },
      data: { status: 'past_due' },
    });
  }

  async recordInvoicePaymentFailed(invoice: StripeInvoice): Promise<void> {
    const customerId =
      typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
    const tenantId = await this.resolveTenantId({
      tenantIdHint: invoice.metadata?.tenantId ?? null,
      stripeSubscriptionId: '',
      stripeCustomerId: customerId ?? '',
    });
    if (!tenantId) {
      this.logger.warn(`invoice.payment_failed sin tenant resoluble (invoice=${invoice.id})`);
      return;
    }

    // Persistimos el fallo (upsert por external_id) con el contador de intentos:
    // así el «retry analysis» puede medir la tasa de recuperación. Al cobrarse
    // luego, `recordStripeInvoice` marca `recoveredAt` sobre esta misma fila.
    const externalId = invoice.id ?? null;
    const line = invoice.lines?.data?.[0];
    const amountCents = invoice.amount_due || invoice.total || 0;
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: { select: { slug: true, name: true } } },
    });
    const existing = externalId
      ? await this.admin.tenantSubscriptionPayment.findFirst({
          where: { provider: 'stripe', externalId },
          select: { id: true, firstFailedAt: true, failedAttempts: true },
        })
      : null;
    if (existing) {
      await this.admin.tenantSubscriptionPayment.update({
        where: { id: existing.id },
        data: {
          status: 'failed',
          failedAttempts: existing.failedAttempts + 1,
          firstFailedAt: existing.firstFailedAt ?? new Date(),
          recoveredAt: null,
        },
      });
    } else {
      await this.admin.tenantSubscriptionPayment.create({
        data: {
          tenantId,
          provider: 'stripe',
          externalId,
          status: 'failed',
          failedAttempts: 1,
          firstFailedAt: new Date(),
          amount: amountCents / 100,
          currency: (invoice.currency ?? 'eur').toUpperCase(),
          planSlug: sub?.plan?.slug ?? null,
          planName: sub?.plan?.name ?? null,
          periodStart: unixToDate(line?.period?.start) ?? unixToDate(invoice.period_start),
          periodEnd: unixToDate(line?.period?.end) ?? unixToDate(invoice.period_end),
        },
      });
    }

    await this.audit.write({
      tenantId,
      userId: null,
      action: 'saas_billing.invoice_payment_failed',
      entityType: 'TenantSubscription',
      entityId: null,
      changes: {
        stripeCustomerId: customerId ?? null,
        ...(externalId ? { invoiceId: externalId } : {}),
      },
      ipAddress: null,
      userAgent: null,
    });
  }

  // ---------------------------------------------------------------------------
  // Helpers privados
  // ---------------------------------------------------------------------------

  private async getOrCreateStripeCustomer(args: {
    tenantId: string;
    tenantName: string;
    billingEmail: string | null;
  }): Promise<string> {
    const existing = await this.prisma.withTenant(
      (tx) => tx.tenantSubscription.findUnique({ where: { tenantId: args.tenantId } }),
      args.tenantId,
    );
    if (existing?.stripeCustomerId) return existing.stripeCustomerId;

    let customerId: string;
    try {
      const customer = await this.stripe.customers.create({
        name: args.tenantName,
        ...(args.billingEmail ? { email: args.billingEmail } : {}),
        metadata: {
          tenantId: args.tenantId,
          source: 'saas_billing',
        },
      });
      customerId = customer.id;
    } catch (err) {
      this.logger.error(
        `Stripe customers.create fallo para tenant ${args.tenantId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new InternalServerErrorException({
        code: 'stripe_api_error',
        message: 'No se pudo crear el cliente Stripe',
      });
    }

    // Persistir customerId. Si todavia no hay row de subscription, fallar
    // explicito: la fila la crea el flujo de registro (Fase 1).
    if (!existing) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene fila tenant_subscriptions; revisar el registro inicial',
      });
    }
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: { stripeCustomerId: customerId },
    });
    return customerId;
  }

  private async resolveTenantId(args: {
    tenantIdHint: string | null;
    stripeSubscriptionId: string;
    stripeCustomerId: string;
  }): Promise<string | null> {
    if (args.stripeSubscriptionId) {
      const bySub = await this.admin.tenantSubscription.findUnique({
        where: { stripeSubscriptionId: args.stripeSubscriptionId },
        select: { tenantId: true },
      });
      if (bySub) return bySub.tenantId;
    }
    if (args.stripeCustomerId) {
      const byCustomer = await this.admin.tenantSubscription.findFirst({
        where: { stripeCustomerId: args.stripeCustomerId },
        select: { tenantId: true },
      });
      if (byCustomer) return byCustomer.tenantId;
    }
    // Los metadatos del evento solo sirven para un alta nueva, que aún no tiene
    // suscripción ni cliente guardados.
    return args.tenantIdHint;
  }

  private toDto(
    row: {
      id: string;
      tenantId: string;
      status: SubscriptionStatus;
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
      cancelAtPeriodEnd: boolean;
      cancelRequestedAt: Date | null;
      cancelRequestReason: string | null;
      stripeCustomerId: string | null;
      stripeSubscriptionId: string | null;
      billingMode: string;
      billingCycle: string;
      planPriceMonthly?: { toString(): string } | null;
      planPriceYearly?: { toString(): string } | null;
      couponId?: string | null;
      couponMonths?: number | null;
      couponStartsAt?: Date | null;
      couponAssignedAt?: Date | null;
      tenant: { billingExempt: boolean };
      plan: {
        id: string;
        slug: string;
        name: string;
        priceMonthly: { toString(): string };
        priceYearly?: { toString(): string };
        features: unknown;
        tenantFeatures?: string[];
        stripePriceId: string | null;
        includedUnits?: number | null;
        isActive: boolean;
      };
    },
    coupon?: {
      id: string;
      code: string;
      discountType: string;
      discountValue: { toString(): string };
      isActive: boolean;
      validUntil: Date | null;
    } | null,
  ): TenantSubscriptionDto {
    // El precio de ESTA suscripción (congelado, decisión 6).
    const priceMonthly = Number((row.planPriceMonthly ?? row.plan.priceMonthly).toString());
    const priceYearly = Number((row.planPriceYearly ?? row.plan.priceYearly ?? 0).toString());
    const cycle = effectiveCycle(row, {
      priceYearly,
      includedUnits: row.plan.includedUnits ?? null,
    });
    const startsAt = row.couponStartsAt ?? null;
    const plan: SubscriptionPlanDto = {
      id: row.plan.id,
      slug: row.plan.slug,
      name: row.plan.name,
      description: null,
      priceMonthly,
      priceYearly,
      currency: 'EUR',
      features: (row.plan.features ?? {}) as Record<string, unknown>,
      tenantFeatures: normalizePlanFeatures(row.plan.tenantFeatures),
      stripePriceId: row.plan.stripePriceId,
      stripePriceIdYearly: null,
      maxUnits: null,
      maxFacilities: null,
      maxUsers: null,
      includedUnits: row.plan.includedUnits ?? null,
      extraUnitPrice: null,
      isActive: row.plan.isActive,
      isPublic: true,
    };
    return {
      id: row.id,
      tenantId: row.tenantId,
      status: row.status,
      currentPeriodStart: row.currentPeriodStart.toISOString(),
      currentPeriodEnd: row.currentPeriodEnd.toISOString(),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      cancelRequest: row.cancelRequestedAt
        ? {
            requestedAt: row.cancelRequestedAt.toISOString(),
            reason: row.cancelRequestReason,
            effectiveAt: row.currentPeriodEnd.toISOString(),
          }
        : null,
      billingExempt: row.tenant.billingExempt,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      billingMode: row.billingMode,
      plan,
      billingCycle: cycle,
      coupon:
        coupon && row.couponId === coupon.id
          ? {
              couponId: coupon.id,
              code: coupon.code,
              discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
              discountValue: Number(coupon.discountValue.toString()),
              months: row.couponMonths ?? null,
              startsAt: startsAt ? startsAt.toISOString() : null,
              endsAt:
                startsAt && row.couponMonths != null
                  ? addMonthsUtc(startsAt, row.couponMonths).toISOString()
                  : null,
              assignedAt: row.couponAssignedAt ? row.couponAssignedAt.toISOString() : null,
              inactive:
                !coupon.isActive ||
                (!!coupon.validUntil && coupon.validUntil.getTime() < Date.now()),
            }
          : null,
    };
  }

  // ==========================================================================
  // Historial de pagos de la suscripción SaaS (persistido en BD)
  // ==========================================================================

  /** Lista los pagos SaaS guardados de un tenant (panel super admin). */
  async listSaasPayments(tenantId: string): Promise<TenantSubscriptionPaymentDto[]> {
    const rows = await this.admin.tenantSubscriptionPayment.findMany({
      where: { tenantId },
      orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map((r) => toPaymentDto(r));
  }

  /**
   * Registra un pago MANUAL de la suscripción (efectivo/transferencia/PayPal/…)
   * y **extiende el periodo** de la suscripción `durationMonths` meses, igual
   * que un cobro de Stripe: a todos los efectos, un pago más.
   *
   * La base de la extensión es `max(currentPeriodEnd, ahora)` para no regalar
   * ni perder días si el periodo aún no había vencido. Deja la suscripción en
   * `active`. Todo en una transacción (pago + extensión atómicos).
   */
  async recordManualPayment(args: {
    tenantId: string;
    provider: string;
    amount: number;
    discount?: number | null | undefined;
    currency: string;
    durationMonths: number;
    /**
     * `true` (default): pago de la suscripción → extiende el periodo (y acumula
     * el crédito para no pisarse con Stripe). `false`: cobro puntual (p. ej. un
     * add-on cobrado en mano de un tenant que paga el plan por Stripe) → NO
     * toca el periodo; solo registra el ingreso + factura.
     */
    extendsPeriod?: boolean;
    paidAt?: Date | null | undefined;
    description?: string | null | undefined;
    /**
     * Código de cupón de plataforma opcional. Si viene, el descuento se calcula
     * en el servidor (no se confía en `args.discount`) y el uso del cupón se
     * incrementa de forma atómica al materializar el pago.
     */
    couponCode?: string | null | undefined;
    /**
     * Cupón vigente ya aplicado por quien cobra (remesa SEPA, Redsys): `amount`
     * ya es el neto. Solo se anota su uso (una vez por pago y una redención
     * por cuota), sin volver a validarlo: el dinero ya está cobrado.
     */
    appliedCoupon?: { couponId: string; discount: number; periods: number } | null;
    /**
     * Protección contra el doble clic (mismo origen, importe y concepto en 60 s
     * devuelve el pago anterior). Quien ya reserva el cobro (el cobro de un
     * extra desde «Hoy») la desactiva: dos meses seguidos son dos pagos.
     */
    dedupe?: boolean;
    /** Ciclo de la cuota desde este pago (sin valor, se queda el que tenga). */
    billingCycle?: 'monthly' | 'yearly' | undefined;
    /**
     * Periodo que paga un cobro puntual (`extendsPeriod: false`), p. ej. el mes
     * de un extra cobrado aparte. Sin él, el periodo vigente de la suscripción.
     */
    period?: { start: Date; end: Date } | undefined;
    /**
     * Con la cuota en Stripe: cancela la suscripción de Stripe, pasa a pago a
     * mano (con el periodo en el día desde el que debe) y el pago la salda.
     */
    switchToManual?: boolean | undefined;
  }): Promise<TenantSubscriptionPaymentDto> {
    const now = new Date();
    // Un pago no puede estar fechado en el futuro (contaría como cobrado ya).
    if (args.paidAt && args.paidAt.getTime() > now.getTime() + 5 * 60_000) {
      throw new BadRequestException({
        code: 'paid_at_in_future',
        message: 'La fecha del pago no puede ser posterior a hoy.',
      });
    }
    const extendsPeriod = args.extendsPeriod !== false;

    // Todo lo que puede rechazar el pago, ANTES de tocar nada (antes «pasar a
    // pago a mano» cancelaba Stripe y después fallaba el cupón).
    const pre = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: args.tenantId },
      include: {
        plan: {
          select: { name: true, priceMonthly: true, priceYearly: true, includedUnits: true },
        },
      },
    });
    const prePlan = pre
      ? {
          name: pre.plan.name,
          priceMonthly: Number(pre.planPriceMonthly ?? pre.plan.priceMonthly),
          priceYearly: Number(pre.planPriceYearly ?? pre.plan.priceYearly),
          includedUnits: pre.plan.includedUnits,
        }
      : null;
    // Decisión 8: sin precio anual (o con cuota por trastero) no hay ciclo anual.
    if (args.billingCycle === 'yearly' && prePlan && !planSupportsYearly(prePlan)) {
      throw new BadRequestException({
        code: 'yearly_not_available',
        message: 'Este plan no tiene precio anual: la cuota se paga por meses.',
      });
    }
    // Cupón de plataforma: el descuento lo calcula el servidor con el cálculo
    // único (solo la cuota del plan, por meses). Con cupón, `args.amount` es el
    // precio de lista y se cobra y factura el neto; sin él, `args.amount` es lo
    // cobrado y `args.discount` solo informa. El cupón queda asignado a la
    // suscripción (un canje); el que ya tiene asignado vale aunque esté
    // desactivado o caducado (decisión 4).
    let couponId: string | null = args.appliedCoupon?.couponId ?? null;
    let couponCode: string | null = null;
    let discount = args.appliedCoupon ? args.appliedCoupon.discount : (args.discount ?? null);
    let amount = args.amount;
    if (args.couponCode && !args.appliedCoupon) {
      if (!extendsPeriod) {
        throw new BadRequestException({
          code: 'coupon_not_for_addon',
          message: 'El cupón solo descuenta la cuota del plan, no los extras.',
        });
      }
      if (!pre || !prePlan) {
        throw new NotFoundException({
          code: 'subscription_not_found',
          message: 'El tenant no tiene una suscripción.',
        });
      }
      const coupon = await this.coupons.resolveRedeemable(args.couponCode, {
        tenantId: args.tenantId,
        planId: pre.planId,
      });
      couponId = coupon.id;
      couponCode = coupon.code;
      const assignedNow = pre.couponId === coupon.id;
      const base = pre.status === 'expired' ? new Date() : pre.currentPeriodEnd;
      const months = assignedNow ? pre.couponMonths : couponDurationMonths(coupon);
      const startsAt = (assignedNow ? pre.couponStartsAt : null) ?? base;
      const endsAt = months == null ? null : addMonthsUtc(startsAt, months);
      const cycle = args.billingCycle ?? effectiveCycle(pre, prePlan);
      const perCuota = cycle === 'yearly' && args.durationMonths % 12 === 0 ? 12 : 1;
      const units = await this.admin.tenantSubscriptionAddon.findFirst({
        where: { tenantId: args.tenantId, suspendedAt: null, addon: { isSystem: true } },
        select: { quantity: true, priceMonthly: true, addon: { select: { name: true } } },
      });
      const pricing = await platformPricing(this.admin);
      const series = computeChargeSeries(
        {
          plan: prePlan,
          cycle: perCuota === 12 ? 'yearly' : 'monthly',
          extraUnits: units
            ? {
                quantity: units.quantity,
                // Al precio congelado en la suscripción (decisión 14).
                unitPrice: Number(pre.extraUnitPrice ?? units.priceMonthly),
                name: units.addon.name,
              }
            : null,
          coupon: {
            code: coupon.code,
            discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
            discountValue: Number(coupon.discountValue),
            monthsLeft: couponMonthsLeftAt(base, endsAt),
          },
          pricing,
        },
        Math.max(1, Math.floor(args.durationMonths / perCuota)),
      );
      // Ya no le quedan meses (p. ej. «un solo uso» ya gastado): mejor avisar
      // que registrar el pago a precio completo creyendo que lleva descuento.
      if (series.couponMonthsUsed === 0) {
        throw new BadRequestException({
          code: 'coupon_already_used',
          message: 'Este tenant ya ha gastado los meses de descuento de este cupón.',
        });
      }
      discount = Math.min(series.discount, round2(args.amount));
      amount = Math.max(0, round2(args.amount - discount));
    }

    // Cliente de Stripe que paga por transferencia: deja de ser de Stripe (para
    // que Stripe no lo vuelva a cobrar ni lo deje en impago) y el periodo vuelve
    // al día desde el que debe; el pago lo extiende desde ahí.
    if (args.switchToManual && extendsPeriod && pre?.billingMode === 'stripe') {
      await this.setBillingMode(args.tenantId, 'manual');
    }
    // Solo hace falta para deducir el ciclo de un pago de años enteros.
    const pricing =
      extendsPeriod && !args.billingCycle && args.durationMonths >= 12
        ? await platformPricing(this.admin)
        : null;

    // Todo lo que decide y escribe el periodo/pago va DENTRO de una única
    // transacción, serializada por un advisory lock por tenant: sin esto, dos
    // registros de pago manual concurrentes (doble clic, reintento de red)
    // podían leer AMBOS el mismo `sub`/dedup-window vacío antes de que
    // cualquiera comprometiera su escritura → periodo extendido dos veces +
    // ingreso duplicado.
    let voidedCancelRequest = false;
    const { payment, couponAlreadyRecent } = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text))`;

      const sub = await tx.tenantSubscription.findUnique({
        where: { tenantId: args.tenantId },
        include: {
          plan: { select: { slug: true, name: true, priceMonthly: true, priceYearly: true } },
          tenant: { select: { status: true } },
        },
      });
      if (!sub) {
        throw new NotFoundException({
          code: 'subscription_not_found',
          message: 'El tenant no tiene una suscripción.',
        });
      }

      // Idempotencia anti-doble-submit: un doble clic o reintento de red lo
      // aplicaría DOS veces. Si ya hay un pago idéntico (mismo origen, importe
      // y concepto) en los últimos 60 s, se devuelve (y la respuesta lo dice).
      if (args.dedupe !== false) {
        const dedupeWindow = new Date(Date.now() - 60_000);
        const recent = await tx.tenantSubscriptionPayment.findFirst({
          where: {
            tenantId: args.tenantId,
            provider: args.provider,
            amount,
            // Dos extras del mismo precio cobrados seguidos son pagos distintos.
            description: args.description ?? null,
            status: 'paid',
            createdAt: { gte: dedupeWindow },
          },
          orderBy: { createdAt: 'desc' },
        });
        if (recent) return { payment: recent, couponAlreadyRecent: true };
      }
      // El canje del cupón se hace dentro de la transacción: si se ha agotado
      // entretanto, el pago no se aplica. Un cupón ya cobrado (SEPA, Redsys,
      // por cuotas) ya está asignado: las renovaciones no gastan usos.
      if (couponCode && !args.appliedCoupon) {
        await this.coupons.assignToTenant(args.tenantId, couponCode, { tx, source: 'manual' });
      }

      // Cobro puntual (add-on) que NO extiende el periodo: registra el pago
      // sobre el periodo VIGENTE, sin tocar la suscripción (el periodo lo
      // lleva Stripe).
      if (!extendsPeriod) {
        const created = await tx.tenantSubscriptionPayment.create({
          data: {
            tenantId: args.tenantId,
            provider: args.provider,
            externalId: null,
            status: 'paid',
            amount,
            discount,
            couponId,
            currency: args.currency,
            planSlug: sub.plan.slug,
            planName: sub.plan.name,
            description: args.description ?? null,
            // El mes del extra que se cobra (con plan anual, antes decía «un año»).
            periodStart: args.period?.start ?? sub.currentPeriodStart,
            periodEnd: args.period?.end ?? sub.currentPeriodEnd,
            paidAt: args.paidAt ?? now,
          },
        });
        return { payment: created, couponAlreadyRecent: false };
      }

      // El periodo se extiende SIEMPRE desde `currentPeriodEnd` (la fecha en
      // la que debía haber pagado), no desde la fecha del pago → un pago
      // tardío no regala el tiempo impagado ni deja hueco (si pagó 1 mes
      // debiendo 3, sigue en mora).
      // Salvo si viene de solo lectura (prueba terminada sin pagar o Stripe
      // terminado): ese tiempo no lo pudo usar, así que el periodo empieza al
      // pagar (aunque el fin guardado estuviera en el futuro: el periodo que
      // Stripe no llegó a cobrar).
      const base = sub.status === 'expired' ? now : sub.currentPeriodEnd;
      const newEnd = addMonths(base, args.durationMonths);
      // ¿El nuevo periodo cubre «ahora»? Si no (pago parcial de un moroso), la
      // suscripción sigue `past_due` y el tenant NO se reactiva.
      const covered = newEnd > now;
      // Días de crédito que aporta este pago. El acumulador SOLO tiene
      // sentido si el tenant también cobra por Stripe (para que el webhook
      // SUME este tiempo en vez de pisarlo).
      const accrues = sub.stripeSubscriptionId != null;
      const addedDays = accrues ? diffInDays(base, newEnd) : 0;
      // Ciclo: el elegido; si no, un pago de años enteros al precio anual (por
      // el administrador, no por SEPA ni Redsys, que cobran por meses) pasa a
      // anual. Nunca se deduce de la duración del periodo.
      const cycle =
        args.billingCycle ??
        (pricing &&
        !AUTOMATIC_PROVIDERS.has(args.provider) &&
        looksYearly(
          amount + Number(discount ?? 0),
          args.durationMonths,
          Number(sub.plan.priceMonthly),
          Number(sub.plan.priceYearly),
          pricing,
        )
          ? 'yearly'
          : undefined);

      const created = await tx.tenantSubscriptionPayment.create({
        data: {
          tenantId: args.tenantId,
          provider: args.provider,
          externalId: null,
          status: 'paid',
          amount,
          discount,
          couponId,
          currency: args.currency,
          planSlug: sub.plan.slug,
          planName: sub.plan.name,
          description: args.description ?? null,
          periodStart: base,
          periodEnd: newEnd,
          paidAt: args.paidAt ?? now,
          extendedPeriod: true,
        },
      });
      // Lo descontado suma al canje y, la primera vez, empiezan a contar sus meses.
      if (couponId) {
        await this.coupons.recordApplied(tx, {
          tenantId: args.tenantId,
          couponId,
          discount: Number(discount ?? 0),
          periodStart: base,
        });
      }
      await tx.tenantSubscription.update({
        where: { tenantId: args.tenantId },
        data: {
          // El periodo pagado empieza donde empieza este pago (antes se quedaba
          // en la fecha de alta y a los seis meses parecía «anual»).
          currentPeriodStart: base,
          currentPeriodEnd: newEnd,
          ...(cycle ? { billingCycle: cycle } : {}),
          // Si el pago cubre hasta hoy → activa; si es un pago parcial de un
          // moroso que aún no alcanza «ahora» → sigue past_due (impago).
          status: covered ? 'active' : 'past_due',
          manualExtensionDays: { increment: addedDays },
          // Un pago posterior anula la baja pedida: el tenant sigue.
          cancelRequestedAt: null,
          cancelRequestReason: null,
        },
      });
      voidedCancelRequest = saasCancelVoidedByPayment({
        extendsPeriod,
        hadRequest: sub.cancelRequestedAt != null,
      });
      // Primer pago del plan tras la prueba (o tras el solo lectura): los
      // extras contratados mientras tanto empiezan a cobrarse con él.
      const startsPaying =
        covered &&
        (sub.tenant.status === 'trial' || sub.status === 'trial' || sub.status === 'expired');
      if (startsPaying) await startAddonCharges(tx, args.tenantId, base);
      // Un pago que cubre el periodo activa el tenant: sale del periodo de
      // prueba (`trial`, ya está pagando) o del dunning (`suspended`, pago
      // regularizado). El filtro por estado no toca `active` ni `cancelled`
      // (una baja no revive por un cobro retroactivo). Si el pago NO cubre
      // hasta hoy, no se reactiva.
      // Una suspensión a mano por otro motivo no la levanta un cobro: solo la
      // del impago.
      if (covered) {
        // Pagado por otra vía: el rechazo de la tarjeta guardada ya no es actual.
        await tx.platformRedsysCard.updateMany({
          where: { tenantId: args.tenantId, lastError: { not: null } },
          data: { lastError: null },
        });
        await tx.tenant.updateMany({
          where: { id: args.tenantId, status: 'trial' },
          data: { status: 'active', trialEndsAt: null },
        });
        await tx.tenant.updateMany({
          where: { id: args.tenantId, ...SUSPENDED_FOR_NONPAYMENT },
          data: { status: 'active', trialEndsAt: null, churnReason: null, canceledAt: null },
        });
      }

      return { payment: created, couponAlreadyRecent: false };
    });

    // Un doble clic devuelve el pago ya registrado: no se vuelve a anotar nada.
    if (couponAlreadyRecent) return { ...toPaymentDto(payment), deduplicated: true };

    // Una propuesta de cuota con este plan queda aceptada al pagarla.
    if (extendsPeriod) await this.acceptQuoteOffers(args.tenantId);
    // Pagado por otra vía con un adeudo SEPA ya en una remesa sin confirmar: se
    // quita de la remesa (si no, se cobraría la misma cuota dos veces).
    if (extendsPeriod && args.provider !== 'sepa' && args.provider !== 'coupon') {
      await this.sepaDebits
        .removePendingForTenant(args.tenantId, 'La cuota se ha pagado por otra vía')
        .catch((err) =>
          this.logger.warn(
            `[platform-sepa] quitar el adeudo pagado por otra vía de ${args.tenantId}: ${err instanceof Error ? err.message : err}`,
          ),
        );
    }
    if (voidedCancelRequest) {
      await this.audit.write({
        tenantId: args.tenantId,
        userId: null,
        action: 'saas_billing.cancel_request_voided',
        entityType: 'TenantSubscription',
        changes: { byPayment: payment.id },
        ipAddress: null,
        userAgent: null,
      });
    }

    // Factura del SaaS (best-effort; solo si la facturación está activada).
    await this.platformInvoices.issueForPaymentBestEffort(payment.id);

    return toPaymentDto(payment);
  }

  /**
   * Pasa un tenant de cobro por Stripe a PAGO MANUAL (transferencia/efectivo):
   * cancela la suscripción en Stripe (deja de cobrar) y la desvincula de nuestra
   * BD, dejándola `active` y **conservando `currentPeriodEnd`** (no pierde el
   * tiempo ya pagado). A partir de aquí el cobro es manual (el enforcement marca
   * `past_due` + banner cuando venza). Best-effort con Stripe: si la sub ya no
   * existe o Stripe no está configurado, solo desvincula.
   *
   * Resetea `manualExtensionDays` a 0: el crédito ya está reflejado en
   * `currentPeriodEnd`; si el tenant volviera a Stripe más tarde, no debe
   * regalársele ese tiempo otra vez (el weblog lo sumaría de nuevo).
   */
  /** Modo de cobro de la suscripción del tenant (null si no tiene). */
  async getBillingModeOf(tenantId: string): Promise<string | null> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingMode: true },
    });
    return sub?.billingMode ?? null;
  }

  /** @deprecated usa `setBillingMode(tenantId, 'manual')`. Se conserva por compatibilidad de nombre con el endpoint admin existente. */
  async switchToManualBilling(tenantId: string): Promise<void> {
    await this.setBillingMode(tenantId, 'manual');
  }

  /**
   * Cambia el modo de cobro de la suscripción a 'manual' o 'sepa'. 'stripe'
   * NO es un destino directo de este método — no se puede crear una
   * suscripción Stripe sin el Checkout del navegador del tenant; a 'stripe'
   * solo se llega confirmando un pago real (`syncSubscriptionFromStripe`).
   *
   * Al salir de 'stripe' cancela la suscripción en Stripe (best-effort, no
   * bloquea si ya estaba cancelada o si Stripe no está configurado) y
   * resetea los campos asociados — mismo reseteo tanto si el destino es
   * 'manual' como 'sepa' (ninguno de los dos tiene objeto Stripe).
   *
   * El mandato SEPA del tenant (si existe) NUNCA se toca aquí: sigue activo
   * aunque el modo actual no sea 'sepa', así volver a domiciliar más
   * adelante no exige volver a autorizar.
   */
  async setBillingMode(tenantId: string, mode: 'manual' | 'sepa'): Promise<void> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        id: true,
        stripeSubscriptionId: true,
        billingMode: true,
        status: true,
        currentPeriodStart: true,
        currentPeriodEnd: true,
        manualExtensionDays: true,
      },
    });
    if (!sub) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'Suscripción no encontrada',
      });
    }
    if (sub.billingMode === mode) {
      throw new BadRequestException({
        code: 'already_in_mode',
        message: `La suscripción ya está en modo ${mode}`,
      });
    }
    if (mode === 'sepa') {
      // Un tenant dado de baja no paga (decisión 4): no se le domicilia.
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, deletedAt: true },
      });
      if (!tenant || tenant.deletedAt || tenant.status === 'cancelled') {
        throw new BadRequestException({
          code: 'tenant_cancelled',
          message: 'El tenant está dado de baja: no se le puede domiciliar la cuota.',
        });
      }
      const hasMandate = await this.platformSepaMandates.hasActiveMandate(tenantId);
      if (!hasMandate) {
        throw new BadRequestException({
          code: 'no_active_mandate',
          message: 'El tenant debe dar de alta un mandato SEPA antes de pasar a este modo',
        });
      }
    }

    // Stripe tiene que dejar de cobrar ANTES de cambiar el modo: si la
    // cancelación falla y seguimos, Stripe cobra cada mes y además el nuevo modo
    // (doble cobro), sin que esos cobros se registren.
    if (sub.stripeSubscriptionId) {
      await this.cancelStripeSubscriptionOrThrow(tenantId, sub.stripeSubscriptionId);
    }

    // Una prueba sigue en prueba y una prueba vencida sigue en solo lectura:
    // cambiar cómo se cobra no es pagar. Un impago sigue siendo un impago; si
    // venía de Stripe, Stripe ya había avanzado el periodo al del cobro que
    // falló, así que vuelve al día desde el que se debe.
    const fromStripe = sub.billingMode === 'stripe' && !!sub.stripeSubscriptionId;
    const periodEnd =
      fromStripe && sub.status === 'past_due' ? subscriptionDueDate(sub) : sub.currentPeriodEnd;
    const status =
      sub.status === 'trial' || sub.status === 'expired' || sub.status === 'past_due'
        ? sub.status
        : 'active';
    // Extras que se cobraban a mano con meses vencidos: al domiciliar pasan a ir
    // en la remesa y esa deuda dejaría de verse. Se avisa para cobrarla antes.
    // En prueba o en solo lectura los extras aún no se cobran (empiezan con el
    // primer pago del plan), y uno recién contratado vence hoy: no se avisa.
    const charging = sub.status !== 'trial' && sub.status !== 'expired';
    const lapsedAddons =
      mode === 'sepa' && charging
        ? await this.admin.tenantSubscriptionAddon.count({
            where: {
              tenantId,
              billingMode: { not: 'stripe' },
              suspendedAt: null,
              nextChargeAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
              addon: { isSystem: false },
            },
          })
        : 0;
    // Los extras pagados a mano por adelantado no se vuelven a cobrar: la cuota
    // domiciliada no los lleva hasta su fecha de cobro (`computeSubscriptionDue`).
    // Al salir de SEPA, los extras dejan de ir en la remesa: se cobran aparte
    // desde el fin del periodo pagado (no desde la fecha en que se contrataron).
    const addonsFrom = periodEnd.getTime() > Date.now() ? periodEnd : new Date();

    await this.admin.$transaction([
      this.admin.tenantSubscription.update({
        where: { tenantId },
        data: {
          stripeSubscriptionId: null,
          // Un aviso de Stripe a medio tratar no la vuelve a enlazar.
          stripeSyncTicket: { increment: 1 },
          // El cliente de Stripe se conserva: los avisos tardíos de Stripe siguen
          // encontrando al tenant y, si vuelve a suscribirse, no se duplica.
          cancelAtPeriodEnd: false,
          status,
          // El periodo pagado empieza donde estuviera; si venía de Stripe con el
          // cobro impagado, en el día desde el que debe.
          ...(periodEnd.getTime() !== sub.currentPeriodEnd.getTime()
            ? { currentPeriodStart: periodEnd }
            : {}),
          currentPeriodEnd: periodEnd,
          manualExtensionDays: 0,
          billingMode: mode,
          // La remesa cobra siempre la cuota mensual.
          ...(mode === 'sepa' ? { billingCycle: 'monthly' } : {}),
        },
      }),
      // Los extras que cobraba Stripe pasan a cobrarse con el nuevo modo, desde
      // el fin del periodo que ya está pagado.
      ...this.detachStripeAddons(tenantId, periodEnd),
      ...(sub.billingMode === 'sepa' && mode === 'manual'
        ? [
            this.admin.tenantSubscriptionAddon.updateMany({
              where: {
                tenantId,
                billingMode: { not: 'stripe' },
                suspendedAt: null,
                addon: { isSystem: false },
              },
              data: { nextChargeAt: addonsFrom },
            }),
          ]
        : []),
    ]);
    // Deja de domiciliar: el adeudo que ya estuviera en una remesa sin
    // confirmar sale de ella (antes se cobraba igual).
    if (sub.billingMode === 'sepa' && mode !== 'sepa') {
      await this.sepaDebits.removePendingForTenant(
        tenantId,
        'Ha dejado de pagar por domiciliación',
      );
    }
    if (lapsedAddons > 0) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_billing.addons_owed_before_sepa',
            title: 'Extras sin cobrar antes de domiciliar',
            body: `El tenant pasa a domiciliación SEPA con ${lapsedAddons} extra(s) con meses sin cobrar. Desde ahora van en la remesa: cobra lo atrasado a mano.`,
            link: `/admin/tenants/${tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }

    await this.audit.write({
      tenantId,
      userId: null,
      action: 'saas_billing.billing_mode_changed',
      entityType: 'TenantSubscription',
      entityId: sub.id,
      changes: {
        from: sub.billingMode,
        to: mode,
        previousStripeSubscriptionId: sub.stripeSubscriptionId,
        status,
        currentPeriodEnd: periodEnd.toISOString(),
      },
      ipAddress: null,
      userAgent: null,
    });
  }

  /**
   * Anota la deuda que tiene al darse de baja (baja por impago): las cuotas
   * vencidas sin pagar a fecha `at` (sin las que están en el banco). Se calcula
   * antes de cancelar (después ya no se le cobra). Devuelve null si no debía.
   */
  async recordDebtAtCancel(
    tenantId: string,
    at = new Date(),
  ): Promise<{ amount: number; periods: number; since: Date } | null> {
    const due = await subscriptionDueOf(this.admin, tenantId, at);
    const owed = (due?.overdue?.installments ?? []).filter((i) => !i.inBank);
    const amount = round2(owed.reduce((sum, i) => sum + i.amount, 0));
    if (owed.length === 0 || amount <= 0) return null;
    const debt = { amount, periods: owed.length, since: owed[0]!.date };
    await this.admin.tenantSubscription.update({
      where: { tenantId },
      data: {
        cancelledDebtAmount: debt.amount,
        cancelledDebtPeriods: debt.periods,
        cancelledDebtSince: debt.since,
      },
    });
    return debt;
  }

  /**
   * Antes de anonimizar un tenant: deja de cobrarse por cualquier vía. Cancela
   * la suscripción de Stripe (si Stripe no lo confirma, lanza y no se sigue) y
   * deja la suscripción cancelada en pago manual, con los extras fuera de
   * Stripe. El mandato SEPA y la tarjeta de Redsys los quita la anonimización.
   */
  async stopChargingForAnonymize(tenantId: string): Promise<void> {
    await this.stopAllCharging(tenantId, { stopManualAddons: false });
  }

  /**
   * Deja de cobrarse por cualquier vía (al dar de baja o anonimizar): cancela la
   * suscripción de Stripe (si Stripe no lo confirma, lanza 409 y no se sigue),
   * pasa la cuota a pago manual (sale de la remesa SEPA y del cobro automático
   * de Redsys) y, con `stopManualAddons`, los extras dejan de tener próximo
   * cobro. El mandato SEPA y la tarjeta guardada se conservan (deshacer la
   * baja no pide volver a autorizarlos).
   */
  async stopAllCharging(
    tenantId: string,
    opts: { stopManualAddons: boolean } = { stopManualAddons: true },
  ): Promise<{ stripeCancelled: boolean; previousMode: string | null }> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubscriptionId: true, billingMode: true },
    });
    if (!sub) return { stripeCancelled: false, previousMode: null };
    if (sub.stripeSubscriptionId) {
      try {
        await this.cancelStripeSubscriptionOrThrow(tenantId, sub.stripeSubscriptionId);
      } catch (err) {
        throw new ConflictException({
          code: 'stripe_cancel_failed',
          message:
            'Stripe no ha confirmado la cancelación de su suscripción: no se sigue para que no se le cobre más. Cancélala en Stripe y vuelve a intentarlo.',
          details: { cause: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    await this.admin.$transaction([
      this.admin.tenantSubscription.update({
        where: { tenantId },
        data: {
          stripeSubscriptionId: null,
          // Un aviso de Stripe a medio tratar no la vuelve a enlazar.
          stripeSyncTicket: { increment: 1 },
          cancelAtPeriodEnd: false,
          manualExtensionDays: 0,
          // El estado no se toca: las métricas lo cuentan como baja por el
          // tenant (cancelado y con fecha de baja), no por la suscripción.
          billingMode: 'manual',
        },
      }),
      this.admin.tenantSubscriptionAddon.updateMany({
        where: { tenantId, billingMode: 'stripe' },
        data: { billingMode: 'manual', stripeSubscriptionItemId: null, nextChargeAt: null },
      }),
      ...(opts.stopManualAddons
        ? [
            this.admin.tenantSubscriptionAddon.updateMany({
              where: { tenantId, billingMode: 'manual' },
              data: { nextChargeAt: null },
            }),
          ]
        : []),
    ]);
    // Baja o anonimización: el adeudo de una remesa sin confirmar sale de ella.
    if (sub.billingMode === 'sepa') {
      await this.sepaDebits.removePendingForTenant(tenantId, 'El tenant se da de baja', {
        notifyTenant: false,
      });
    }
    return { stripeCancelled: !!sub.stripeSubscriptionId, previousMode: sub.billingMode };
  }

  /**
   * Deshace lo que dio un pago de la cuota (dentro de la transacción del
   * llamador, con el candado del tenant): quita la ampliación del periodo
   * (aunque después hubiera otros pagos), devuelve el uso del cupón y, si queda
   * debiendo y el periodo ya venció, vuelve a pago pendiente. Lo usan anular un
   * pago a mano y registrar la devolución de un pago con tarjeta.
   */
  private async undoPaymentInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    payment: {
      id: string;
      extendedPeriod: boolean;
      periodStart: Date | null;
      periodEnd: Date | null;
      couponId: string | null;
      discount: unknown;
    },
    now: Date,
  ): Promise<{ periodEnd: Date | null; pastDue: boolean; coupons: number }> {
    const [sub, tenant] = await Promise.all([
      tx.tenantSubscription.findUnique({ where: { tenantId: tenantId } }),
      tx.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, billingExempt: true },
      }),
    ]);
    let periodEnd: Date | null = null;
    let pastDue = false;
    if (payment.extendedPeriod && payment.periodStart && payment.periodEnd && sub) {
      // Se quita lo que alargó (aunque después hubiera otros pagos).
      const shift = payment.periodEnd.getTime() - payment.periodStart.getTime();
      periodEnd = new Date(sub.currentPeriodEnd.getTime() - shift);
      const days = diffInDays(payment.periodStart, payment.periodEnd);
      pastDue =
        periodEnd < now &&
        !tenant?.billingExempt &&
        tenant?.status !== 'trial' &&
        (sub.status === 'active' || sub.status === 'past_due');
      await tx.tenantSubscription.update({
        where: { tenantId: tenantId },
        data: {
          currentPeriodEnd: periodEnd,
          ...(sub.stripeSubscriptionId
            ? { manualExtensionDays: Math.max(0, sub.manualExtensionDays - days) }
            : // Fuera de Stripe el periodo pagado no puede empezar después de acabar.
              sub.currentPeriodStart > periodEnd
              ? { currentPeriodStart: periodEnd }
              : {}),
          ...(pastDue ? { status: 'past_due' as const } : {}),
        },
      });
      // Los pasos del escalado de ese periodo ya se dieron antes del pago: se
      // borran para que, si vuelve a deber, el escalado actúe de nuevo.
      if (pastDue) {
        await tx.platformDunningEvent.deleteMany({
          where: { tenantId: tenantId, periodEnd },
        });
      }
    }
    // Lo que descontó el cupón sale de su canje (el cupón sigue asignado: el
    // canje no se deshace por anular un cobro).
    await this.coupons.reverseApplied(tx, { ...payment, tenantId });
    return { periodEnd, pastDue, coupons: payment.couponId ? 1 : 0 };
  }

  /**
   * Anula un pago de la cuota registrado a mano por error: deshace la
   * ampliación del periodo que dio, devuelve el uso del cupón, marca el pago
   * como anulado (no se borra) y su factura recibe la rectificativa de abono.
   * Si después queda debiendo y el periodo ya venció, vuelve a pago pendiente.
   */
  async voidManualPayment(args: {
    tenantId: string;
    paymentId: string;
    reason: string;
  }): Promise<TenantSubscriptionPaymentDto> {
    const now = new Date();
    const result = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text))`;
      const payment = await tx.tenantSubscriptionPayment.findFirst({
        where: { id: args.paymentId, tenantId: args.tenantId },
      });
      if (!payment) {
        throw new NotFoundException({ code: 'payment_not_found', message: 'Pago no encontrado' });
      }
      if (!isVoidableManualPayment(payment)) {
        throw new BadRequestException({
          code: 'payment_not_voidable',
          message:
            'Solo se anula un pago registrado a mano, cobrado y sin devoluciones (los de Stripe, SEPA o Redsys se devuelven desde allí).',
        });
      }
      const undone = await this.undoPaymentInTx(tx, args.tenantId, payment, now);
      const updated = await tx.tenantSubscriptionPayment.update({
        where: { id: payment.id },
        data: { status: 'voided', voidedAt: now, voidReason: args.reason },
      });
      return { payment: updated, ...undone };
    });

    // La factura de ese pago recibe su abono (si se emitió).
    try {
      await this.platformInvoices.creditForPayment(
        result.payment.id,
        Number(result.payment.amount),
        `Pago anulado: ${args.reason}`,
      );
    } catch (err) {
      this.logger.warn(
        `No se pudo abonar la factura del pago anulado ${result.payment.id}: ${String(err)}`,
      );
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: null,
      action: 'saas_billing.manual_payment_voided',
      entityType: 'TenantSubscriptionPayment',
      entityId: result.payment.id,
      changes: {
        reason: args.reason,
        amount: Number(result.payment.amount),
        currentPeriodEnd: result.periodEnd?.toISOString() ?? null,
        pastDue: result.pastDue,
        couponUsesReturned: result.coupons,
      },
      ipAddress: null,
      userAgent: null,
    });
    return toPaymentDto(result.payment);
  }

  /**
   * Devolución (o contracargo) de un pago de la cuota hecho con tarjeta o Bizum
   * por el TPV de la plataforma, hecha en el panel del banco: el banco no avisa
   * a la aplicación, así que el super admin la registra aquí. Devolución total:
   * deshace el periodo que dio y el uso del cupón (como anular un pago) y la
   * factura recibe su abono. Parcial: solo el abono por lo devuelto.
   */
  async recordGatewayRefund(args: {
    tenantId: string;
    paymentId: string;
    amount?: number | undefined;
    reason: string;
  }): Promise<TenantSubscriptionPaymentDto> {
    const now = new Date();
    const result = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.tenantId}::text))`;
      const payment = await tx.tenantSubscriptionPayment.findFirst({
        where: { id: args.paymentId, tenantId: args.tenantId },
      });
      if (!payment) {
        throw new NotFoundException({ code: 'payment_not_found', message: 'Pago no encontrado' });
      }
      if (!isRefundableGatewayPayment(payment)) {
        throw new BadRequestException({
          code: 'payment_not_refundable',
          message: 'Solo se registra la devolución de un pago con tarjeta o Bizum (TPV) cobrado.',
        });
      }
      const total = Number(payment.amount);
      const before = Number(payment.refundedAmount ?? 0);
      const left = round2(total - before);
      const delta = round2(Math.min(args.amount ?? left, left));
      if (!(delta > 0)) {
        throw new BadRequestException({
          code: 'refund_amount_invalid',
          message: `El importe a devolver debe estar entre 0,01 € y ${left.toFixed(2)} €.`,
        });
      }
      const refunded = round2(before + delta);
      const full = refunded >= total;
      // Devuelto entero: el pago deja de pagar su periodo (y el cupón recupera el uso).
      const undone = full
        ? await this.undoPaymentInTx(tx, args.tenantId, payment, now)
        : { periodEnd: null, pastDue: false, coupons: 0 };
      const updated = await tx.tenantSubscriptionPayment.update({
        where: { id: payment.id },
        data: {
          refundedAmount: refunded,
          refundedAt: now,
          status: full ? 'refunded' : 'partially_refunded',
        },
      });
      return { payment: updated, delta, full, ...undone };
    });
    try {
      await this.platformInvoices.creditForPayment(
        result.payment.id,
        result.delta,
        `Devolución del cobro con tarjeta: ${args.reason}`,
      );
    } catch (err) {
      this.logger.warn(
        `No se pudo abonar la factura del pago devuelto ${result.payment.id}: ${String(err)}`,
      );
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: null,
      action: 'saas_billing.gateway_refund_recorded',
      entityType: 'TenantSubscriptionPayment',
      entityId: result.payment.id,
      changes: {
        reason: args.reason,
        amount: result.delta,
        full: result.full,
        currentPeriodEnd: result.periodEnd?.toISOString() ?? null,
        pastDue: result.pastDue,
        couponUsesReturned: result.coupons,
      },
      ipAddress: null,
      userAgent: null,
    });
    return toPaymentDto(result.payment);
  }

  /**
   * Cancela la suscripción de Stripe y solo sigue si Stripe confirma que ya no
   * cobra (cancelada ahora, ya cancelada o inexistente). Sin Stripe configurado
   * (desarrollo) no hay nada que cancelar.
   */
  private async cancelStripeSubscriptionOrThrow(
    tenantId: string,
    stripeSubscriptionId: string,
  ): Promise<void> {
    if (!this.stripeConfigured()) return;
    try {
      await this.stripe.subscriptions.cancel(stripeSubscriptionId);
      return;
    } catch (err) {
      // ¿Ya no cobra? (cancelada antes, o borrada en Stripe).
      const code = (err as { code?: string }).code;
      if (code === 'resource_missing') return;
      try {
        const current = await this.stripe.subscriptions.retrieve(stripeSubscriptionId);
        if (TERMINAL_STRIPE_STATUSES.has(current.status)) return;
      } catch {
        /* sin respuesta de Stripe: no se puede confirmar */
      }
      this.logger.error(
        `No se pudo cancelar la suscripción de Stripe ${stripeSubscriptionId} (tenant ${tenantId}): ${String(err)}`,
      );
      throw new BadGatewayException({
        code: 'stripe_cancel_failed',
        message:
          'Stripe no ha confirmado la cancelación de la suscripción: no se cambia el modo de cobro para no cobrar dos veces. Vuelve a intentarlo o cancélala en el panel de Stripe.',
      });
    }
  }

  /**
   * Extras que se cobraban como líneas de la suscripción de Stripe: al dejar de
   * existir esa suscripción pasan a cobro manual y vuelven a la bandeja «Hoy»
   * (con la cuota por SEPA van en la remesa). Sin esto quedaban «en Stripe» sin
   * cobrarse nunca y con la función activa.
   */
  private detachStripeAddons(tenantId: string, paidUntil: Date) {
    // Lo que ya cobró Stripe cubre hasta el fin del periodo: el siguiente cobro
    // a mano es entonces (no hoy, que lo cobraría dos veces).
    const nextChargeAt = paidUntil.getTime() > Date.now() ? paidUntil : new Date();
    return [
      this.admin.tenantSubscriptionAddon.updateMany({
        where: { tenantId, billingMode: 'stripe' },
        data: { billingMode: 'manual', stripeSubscriptionItemId: null, nextChargeAt },
      }),
    ];
  }

  /**
   * Backfill: trae las facturas del cliente en Stripe y las registra
   * (idempotente). No lanza si Stripe no está configurado o el tenant no tiene
   * `stripeCustomerId` (devuelve `{ synced: 0 }`).
   */
  async syncSaasPaymentsFromStripe(tenantId: string): Promise<{ synced: number }> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: { select: { slug: true, name: true } } },
    });
    if (!sub?.stripeCustomerId) return { synced: 0 };

    let synced = 0;
    try {
      const invoices = await this.stripe.invoices.list({
        customer: sub.stripeCustomerId,
        limit: 100,
      });
      for (const inv of invoices.data) {
        await this.recordStripeInvoice(tenantId, inv, sub.plan);
        synced += 1;
      }
    } catch (err) {
      this.logger.warn(
        `Sync de pagos SaaS desde Stripe falló (tenant=${tenantId}): ${String(err)}`,
      );
    }
    return { synced };
  }

  /** Registra (upsert) un pago desde un webhook de Stripe; resuelve el tenant. */
  async recordStripeInvoiceFromWebhook(invoice: StripeInvoice): Promise<void> {
    // En Stripe SDK v22 `invoice.subscription` ya no está tipado en la factura;
    // resolvemos el tenant por el cliente (único por tenant), que sí está.
    const customerId =
      typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
    const tenantId = await this.resolveTenantId({
      tenantIdHint: null,
      stripeSubscriptionId: '',
      stripeCustomerId: customerId ?? '',
    });
    if (!tenantId) {
      this.logger.warn(`Pago SaaS de Stripe sin tenant resoluble (invoice=${invoice.id})`);
      return;
    }
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: { select: { slug: true, name: true } } },
    });
    await this.recordStripeInvoice(tenantId, invoice, sub?.plan ?? null);
  }

  /** Upsert idempotente (por external_id) de una factura de Stripe en BD. */
  private async recordStripeInvoice(
    tenantId: string,
    invoice: StripeInvoice,
    planHint?: { slug: string; name: string } | null,
  ): Promise<void> {
    const externalId = invoice.id;
    const line = invoice.lines?.data?.[0];
    const amountCents = invoice.amount_paid || invoice.amount_due || invoice.total || 0;
    const data = {
      tenantId,
      provider: 'stripe',
      externalId,
      status: mapInvoiceStatus(invoice.status),
      amount: amountCents / 100,
      currency: (invoice.currency ?? 'eur').toUpperCase(),
      planSlug: planHint?.slug ?? null,
      planName: planHint?.name ?? null,
      description: line?.description ?? invoice.description ?? null,
      periodStart: unixToDate(line?.period?.start) ?? unixToDate(invoice.period_start),
      periodEnd: unixToDate(line?.period?.end) ?? unixToDate(invoice.period_end),
      paidAt: unixToDate(invoice.status_transitions?.paid_at),
      invoiceUrl: invoice.hosted_invoice_url ?? null,
      pdfUrl: invoice.invoice_pdf ?? null,
    };

    const existing = await this.admin.tenantSubscriptionPayment.findFirst({
      where: { provider: 'stripe', externalId },
      select: {
        id: true,
        status: true,
        firstFailedAt: true,
        recoveredAt: true,
        refundedAmount: true,
      },
    });
    if (existing) {
      // Si esta factura había fallado antes y ahora se cobra, marca la
      // recuperación (para el retry analysis).
      const recovered =
        data.status === 'paid' && existing.firstFailedAt && !existing.recoveredAt
          ? { recoveredAt: new Date() }
          : {};
      // El plan con el que se cobró no cambia al volver a leer la factura (el
      // plan actual puede ser otro), y una devolución ya registrada no vuelve a
      // «pagado» (Stripe sigue diciendo `paid` en la factura devuelta).
      const { planSlug: _planSlug, planName: _planName, ...rest } = data;
      const refunded =
        Number(existing.refundedAmount ?? 0) > 0 &&
        (existing.status === 'refunded' || existing.status === 'partially_refunded');
      await this.admin.tenantSubscriptionPayment.update({
        where: { id: existing.id },
        data: { ...rest, ...(refunded ? { status: existing.status } : {}), ...recovered },
      });
      // Cobrada tras un intento fallido: ahora sí lleva su factura (la emisión
      // es idempotente por pago).
      if (data.status === 'paid' && existing.status !== 'paid') {
        await this.platformInvoices.issueForPaymentBestEffort(existing.id);
        await this.clearLostDisputeDebt(tenantId).catch((err: unknown) =>
          this.logger.warn(`[contracargo] no se pudo revisar ${tenantId}: ${String(err)}`),
        );
      }
      return;
    }
    try {
      const created = await this.admin.tenantSubscriptionPayment.create({ data });
      // Factura del SaaS si el pago llegó cobrado (best-effort).
      if (created.status === 'paid') {
        await this.platformInvoices.issueForPaymentBestEffort(created.id);
        await this.clearLostDisputeDebt(tenantId).catch((err: unknown) =>
          this.logger.warn(`[contracargo] no se pudo revisar ${tenantId}: ${String(err)}`),
        );
      }
    } catch (err) {
      // Race con el índice único parcial: ya existe, lo ignoramos.
      this.logger.debug(`recordStripeInvoice create race (invoice=${externalId}): ${String(err)}`);
    }
  }
}

/**
 * Periodicidad que paga hoy por Stripe, deducida del periodo que Stripe fija
 * (un mes o un año): la suscripción de Stripe no tiene prueba propia.
 */
export function billingCycleFromPeriod(start: Date, end: Date): 'monthly' | 'yearly' {
  const days = (end.getTime() - start.getTime()) / 86_400_000;
  return days > 200 ? 'yearly' : 'monthly';
}
