import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  computeSubscriptionCharge,
  couponDurationMonths,
  couponOutcome,
  EXTRA_UNITS_ADDON_SLUG,
  extraUnitsFor,
  type ChargeCycle,
  type CouponOutcomeItem,
  type CouponRedemptionSource,
  type PlatformCouponResultsDto,
} from '@storageos/shared';

import { isPayingSubscription, loadMrrContext } from '../../common/saas-metrics';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { StripeGateway } from '../payments/stripe.gateway';

import { billableUnits } from './billable-units';
import { couponEndsAt, effectiveCycle } from './platform-due';
import { platformPricing } from './platform-pricing';
import { assertStripeSubscriptionWritableInRecovery } from './stripe-subscription-guard';

import type { PlatformCoupon } from '@storageos/database';
import type {
  CreatePlatformCouponInput,
  PlatformCouponDto,
  PlatformCouponRedemptionsDto,
  PlatformCouponTenantsDto,
  SubscriptionCouponPreviewDto,
  UpdatePlatformCouponInput,
} from '@storageos/shared';

/** Redondeo a 2 decimales (importes de dinero). */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

type Tx = Prisma.TransactionClient;

const NO_RESULTS: PlatformCouponResultsDto = {
  tenants: 0,
  captured: 0,
  ended: 0,
  stillPaying: 0,
  retentionPct: null,
  discountTotal: 0,
};

/** Un pago anterior al canje en más de esto: ya era cliente (no lo captó el cupón). */
const CAPTURE_MARGIN_MS = 10 * 60_000;

/** Orígenes de canje que se guardan tal cual (los demás, `manual`). */
const REDEMPTION_SOURCES = new Set<CouponRedemptionSource>([
  'admin',
  'self',
  'offer',
  'manual',
  'stripe',
]);

/** Fila de `platform_coupons` -> DTO. */
function toDto(
  r: PlatformCoupon,
  assigned = 0,
  results: PlatformCouponResultsDto = NO_RESULTS,
): PlatformCouponDto {
  return {
    id: r.id,
    code: r.code,
    discountType: r.discountType as PlatformCouponDto['discountType'],
    discountValue: Number(r.discountValue),
    validUntil: r.validUntil ? r.validUntil.toISOString() : null,
    maxUses: r.maxUses,
    usedCount: r.usedCount,
    isActive: r.isActive,
    planIds: r.planIds,
    durationMonths: r.durationMonths,
    oncePerTenant: r.oncePerTenant,
    validFrom: r.validFrom ? r.validFrom.toISOString() : null,
    stripeReady: !!r.stripeCouponId,
    salesAllowed: r.salesAllowed,
    assignedTenants: assigned,
    results,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** Cupón asignado a una suscripción (lo que guarda `tenant_subscriptions.coupon_*`). */
export interface AssignedCoupon {
  couponId: string;
  code: string;
  discountType: 'percentage' | 'fixed';
  discountValue: number;
  /** Meses de descuento (null = siempre). */
  months: number | null;
  redemptionId: string;
  /** Se acaba de canjear (false si ya lo tenía). */
  newlyAssigned: boolean;
}

/**
 * Cupones de descuento de PLATAFORMA (TrasterOS -> tenant). Tabla global (sin
 * RLS, solo super admin). NO confundir con los cupones de los tenants a sus
 * inquilinos.
 *
 * Desde el 2026-12-04 un cupón se ASIGNA a la suscripción (decisiones 2-5):
 *  - Canjear = asignarlo: cuenta un uso (`used_count` = tenants que lo han
 *    canjeado, con tope en «usos máximos»); las renovaciones no gastan usos.
 *    «Un uso por tenant» impide volver a canjearlo.
 *  - Descuenta la cuota del plan durante sus meses (`couponDurationMonths`),
 *    con el cálculo único de shared, por cualquier vía de cobro.
 *  - Desactivarlo o que caduque impide canjes nuevos; quien ya lo tiene lo
 *    conserva. El super admin lo puede quitar a un tenant.
 *  - Con canjes, tipo y valor no se editan (se crea otro cupón).
 */
@Injectable()
export class PlatformCouponsService {
  private readonly logger = new Logger(PlatformCouponsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly stripeGateway: StripeGateway,
  ) {}

  async list(): Promise<PlatformCouponDto[]> {
    const [rows, assigned, results] = await Promise.all([
      this.admin.platformCoupon.findMany({ orderBy: { createdAt: 'desc' } }),
      this.admin.tenantSubscription.groupBy({
        by: ['couponId'],
        where: { couponId: { not: null } },
        _count: { _all: true },
      }),
      this.results(),
    ]);
    const byCoupon = new Map(assigned.map((a) => [a.couponId, a._count._all]));
    return rows.map((r) => toDto(r, byCoupon.get(r.id) ?? 0, results.get(r.id) ?? NO_RESULTS));
  }

  /**
   * Resultado de cada cupón (mejora 7): tenants que lo canjearon, cuántos
   * captó (no habían pagado nada antes de canjearlo), descuento concedido en
   * sus cobros, a cuántos se les ha acabado el descuento (por sus meses, o se
   * les quitó o se cambió por otro) y cuántos de esos siguen pagando hoy.
   */
  async results(
    couponId?: string,
    now = new Date(),
  ): Promise<Map<string, PlatformCouponResultsDto>> {
    const redemptions = await this.admin.platformCouponRedemption.findMany({
      where: couponId ? { couponId } : {},
      select: { couponId: true, tenantId: true, discount: true, createdAt: true },
    });
    const out = new Map<string, PlatformCouponResultsDto>();
    if (redemptions.length === 0) return out;
    const tenantIds = [...new Set(redemptions.map((r) => r.tenantId))];
    const [subs, payments] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: { tenantId: { in: tenantIds } },
        select: {
          tenantId: true,
          planId: true,
          status: true,
          couponId: true,
          couponMonths: true,
          couponStartsAt: true,
          coupon: { select: { planIds: true } },
          tenant: { select: { status: true, billingExempt: true, deletedAt: true } },
        },
      }),
      // Primer cobro de verdad de cada tenant (no anulado, con importe).
      this.admin.tenantSubscriptionPayment.groupBy({
        by: ['tenantId'],
        where: {
          tenantId: { in: tenantIds },
          status: { in: ['paid', 'partially_refunded', 'refunded'] },
          voidedAt: null,
          amount: { gt: 0 },
        },
        _min: { createdAt: true },
      }),
    ]);
    const subOf = new Map(subs.map((s) => [s.tenantId, s]));
    const firstPaid = new Map(payments.map((p) => [p.tenantId, p._min.createdAt]));
    const groups = new Map<string, { items: CouponOutcomeItem[]; discount: number }>();
    for (const r of redemptions) {
      const sub = subOf.get(r.tenantId);
      const first = firstPaid.get(r.tenantId) ?? null;
      const g = groups.get(r.couponId) ?? { items: [], discount: 0 };
      g.discount += Number(r.discount ?? 0);
      g.items.push({
        captured: !first || first.getTime() >= r.createdAt.getTime() - CAPTURE_MARGIN_MS,
        ended: couponEndedFor(r.couponId, sub, now),
        paying: !!sub && isPayingSubscription(sub, sub.tenant),
      });
      groups.set(r.couponId, g);
    }
    for (const [id, g] of groups) {
      out.set(id, { ...couponOutcome(g.items), discountTotal: round2(g.discount) });
    }
    return out;
  }

  /**
   * Tenants que tienen el cupón asignado ahora (mejora 2): plan, cómo paga,
   * desde cuándo y hasta cuándo descuenta y lo que le descuenta al mes.
   */
  async tenantsOf(id: string, now = new Date()): Promise<PlatformCouponTenantsDto> {
    await this.findOrThrow(id);
    const subs = await this.admin.tenantSubscription.findMany({
      where: { couponId: id },
      orderBy: { couponAssignedAt: 'desc' },
      take: 500,
      select: {
        tenantId: true,
        planId: true,
        billingMode: true,
        couponId: true,
        couponAssignedAt: true,
        couponStartsAt: true,
        couponMonths: true,
        coupon: { select: { planIds: true } },
        plan: { select: { name: true } },
        tenant: { select: { name: true, status: true } },
      },
    });
    const tenantIds = subs.map((s) => s.tenantId);
    const [ctx, redemptions] = await Promise.all([
      tenantIds.length > 0 ? loadMrrContext(this.admin, tenantIds) : null,
      this.admin.platformCouponRedemption.findMany({
        where: { couponId: id, tenantId: { in: tenantIds } },
        select: { tenantId: true, source: true },
      }),
    ]);
    const sourceOf = new Map(redemptions.map((r) => [r.tenantId, r.source]));
    const items = subs.map((s) => {
      const endsAt =
        s.couponMonths != null && s.couponStartsAt
          ? couponEndsAt({ months: s.couponMonths, startsAt: s.couponStartsAt }, s.couponStartsAt)
          : null;
      const finished = couponEndedFor(id, s, now);
      const source = sourceOf.get(s.tenantId) ?? null;
      return {
        tenantId: s.tenantId,
        tenantName: s.tenant.name,
        planName: s.plan.name,
        billingMode: s.billingMode,
        tenantStatus: s.tenant.status,
        assignedAt: s.couponAssignedAt?.toISOString() ?? null,
        startsAt: s.couponStartsAt?.toISOString() ?? null,
        months: s.couponMonths,
        endsAt: endsAt?.toISOString() ?? null,
        finished,
        monthlyDiscount: finished ? 0 : round2(ctx?.discountByTenant.get(s.tenantId) ?? 0),
        source:
          source && REDEMPTION_SOURCES.has(source as CouponRedemptionSource)
            ? (source as CouponRedemptionSource)
            : null,
      };
    });
    return {
      items,
      monthlyDiscount: round2(items.reduce((sum, i) => sum + i.monthlyDiscount, 0)),
    };
  }

  /**
   * Lo que pagaría un tenant en su próxima cuota con un cupón (sin asignarlo):
   * para el diálogo «Asignar cupón» del estado de cuenta y para el tenant antes
   * de pulsar «Aplicar». Lanza 400 con el motivo si no lo puede canjear.
   */
  async previewForTenant(tenantId: string, code: string): Promise<SubscriptionCouponPreviewDto> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: { plan: true, coupon: { select: { id: true, code: true } } },
    });
    if (!sub) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene una suscripción.',
      });
    }
    const coupon = await this.resolveRedeemable(code, { tenantId, planId: sub.planId });
    const plan = {
      name: sub.plan.name,
      priceMonthly: Number(sub.planPriceMonthly ?? sub.plan.priceMonthly) || 0,
      priceYearly: Number(sub.planPriceYearly ?? sub.plan.priceYearly) || 0,
      includedUnits: sub.plan.includedUnits,
    };
    const extra =
      plan.includedUnits != null
        ? extraUnitsFor(await billableUnits(this.admin, tenantId), plan.includedUnits)
        : 0;
    const unitPrice =
      sub.extraUnitPrice != null ? Number(sub.extraUnitPrice) : await this.extraUnitPrice();
    const input = {
      plan,
      cycle: effectiveCycle(sub, plan),
      extraUnits: extra > 0 ? { quantity: extra, unitPrice } : null,
      pricing: await platformPricing(this.admin),
    };
    const months = couponDurationMonths(coupon);
    const before = computeSubscriptionCharge(input);
    const after = computeSubscriptionCharge({
      ...input,
      coupon: {
        code: coupon.code,
        discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
        discountValue: Number(coupon.discountValue),
        monthsLeft: months,
      },
    });
    return {
      code: coupon.code,
      discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
      discountValue: Number(coupon.discountValue),
      months,
      cycle: after.cycle,
      before: before.total,
      after: after.total,
      discount: after.discount,
      replaces: sub.coupon && sub.coupon.id !== coupon.id ? sub.coupon.code : null,
      alreadyAssigned: sub.coupon?.id === coupon.id,
    };
  }

  async create(input: CreatePlatformCouponInput): Promise<PlatformCouponDto> {
    // Un cupón que nace caducado no se podría canjear nunca.
    if (input.validUntil && new Date(input.validUntil).getTime() < Date.now()) {
      throw new BadRequestException({
        code: 'coupon_dates_invalid',
        message: 'La fecha de caducidad ya ha pasado.',
      });
    }
    const existing = await this.admin.platformCoupon.findUnique({ where: { code: input.code } });
    if (existing) throw codeTaken();
    let row: PlatformCoupon;
    try {
      row = await this.admin.platformCoupon.create({
        data: {
          code: input.code,
          discountType: input.discountType,
          discountValue: input.discountValue,
          validUntil: input.validUntil ? new Date(input.validUntil) : null,
          maxUses: input.maxUses ?? null,
          isActive: input.isActive,
          planIds: input.planIds ?? [],
          durationMonths: input.durationMonths ?? null,
          oncePerTenant: input.oncePerTenant ?? false,
          salesAllowed: input.salesAllowed ?? false,
          validFrom: input.validFrom ? new Date(input.validFrom) : null,
        },
      });
    } catch (err) {
      // Dos altas con el mismo código a la vez: la segunda choca con el índice.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw codeTaken();
      }
      throw err;
    }
    return toDto(await this.syncStripe(row, true));
  }

  async update(id: string, input: UpdatePlatformCouponInput): Promise<PlatformCouponDto> {
    const current = await this.findOrThrow(id);
    const changesDiscount =
      (input.discountType !== undefined && input.discountType !== current.discountType) ||
      (input.discountValue !== undefined &&
        Number(input.discountValue) !== Number(current.discountValue));
    if (changesDiscount && (await this.isRedeemed(id, current))) {
      // Decisión 5: lo que pagan quienes lo tienen no cambia por editarlo.
      throw new ConflictException({
        code: 'coupon_locked',
        message:
          'El cupón ya se ha canjeado: su tipo y su valor no se pueden cambiar. Crea otro cupón para la nueva campaña.',
      });
    }
    // Al cambiar solo el tipo o solo el valor, la combinación final también
    // tiene que ser válida (un % nunca por encima del 100).
    const type = input.discountType ?? current.discountType;
    const value = input.discountValue ?? Number(current.discountValue);
    if (type === 'percentage' && value > 100) {
      throw new BadRequestException({
        code: 'coupon_percentage_too_high',
        message: 'Un descuento porcentual no puede superar el 100 %.',
      });
    }
    if (input.maxUses != null && input.maxUses < current.usedCount) {
      throw new BadRequestException({
        code: 'coupon_max_uses_below_used',
        message: `Ya lo han canjeado ${current.usedCount} tenants: los usos máximos no pueden ser menos.`,
      });
    }
    const from =
      input.validFrom !== undefined
        ? input.validFrom
          ? new Date(input.validFrom)
          : null
        : current.validFrom;
    const until =
      input.validUntil !== undefined
        ? input.validUntil
          ? new Date(input.validUntil)
          : null
        : current.validUntil;
    if (from && until && from.getTime() >= until.getTime()) {
      throw new BadRequestException({
        code: 'coupon_dates_invalid',
        message: '«Válido desde» tiene que ser anterior a «Caduca».',
      });
    }
    const row = await this.admin.platformCoupon.update({
      where: { id },
      data: {
        ...(input.discountType !== undefined ? { discountType: input.discountType } : {}),
        ...(input.discountValue !== undefined ? { discountValue: input.discountValue } : {}),
        ...(input.validUntil !== undefined ? { validUntil: until } : {}),
        ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.planIds !== undefined ? { planIds: input.planIds } : {}),
        ...(input.durationMonths !== undefined ? { durationMonths: input.durationMonths } : {}),
        ...(input.oncePerTenant !== undefined ? { oncePerTenant: input.oncePerTenant } : {}),
        ...(input.salesAllowed !== undefined ? { salesAllowed: input.salesAllowed } : {}),
        ...(input.validFrom !== undefined ? { validFrom: from } : {}),
      },
    });
    // En Stripe un cupón no se puede editar: si cambia lo que descuenta, se
    // sustituye por uno nuevo (las suscripciones que ya lo llevan siguen igual).
    const stripeFieldsChanged =
      row.discountType !== current.discountType ||
      Number(row.discountValue) !== Number(current.discountValue) ||
      row.durationMonths !== current.durationMonths ||
      row.oncePerTenant !== current.oncePerTenant ||
      (row.validUntil?.getTime() ?? null) !== (current.validUntil?.getTime() ?? null) ||
      row.isActive !== current.isActive;
    return toDto(await this.syncStripe(row, stripeFieldsChanged));
  }

  /** Vuelve a crear el cupón en Stripe (p. ej. tras cambiar los planes o el IVA). */
  async resyncStripe(id: string): Promise<PlatformCouponDto> {
    const row = await this.findOrThrow(id);
    return toDto(await this.syncStripe(row, true));
  }

  /**
   * Borra un cupón que nunca se ha canjeado (uno con canjes se desactiva: los
   * pagos y facturas que lo llevan siguen siendo la prueba del descuento).
   */
  async remove(id: string): Promise<{ code: string }> {
    const row = await this.findOrThrow(id);
    if (await this.isRedeemed(id, row)) {
      throw new ConflictException({
        code: 'coupon_in_use',
        message: 'El cupón ya se ha usado: desactívalo en vez de borrarlo.',
      });
    }
    // Una propuesta abierta con este cupón se quedaría con un enlace que falla.
    const offers = await this.admin.platformQuoteOffer.count({
      where: {
        couponCode: row.code,
        status: 'sent',
        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
      },
    });
    if (offers > 0) {
      throw new ConflictException({
        code: 'coupon_in_offers',
        message: `Hay ${offers} ${offers === 1 ? 'propuesta abierta' : 'propuestas abiertas'} con este cupón: desactívalo en vez de borrarlo.`,
      });
    }
    await this.deleteStripeCoupon(row.stripeCouponId);
    await this.admin.platformCoupon.delete({ where: { id } });
    return { code: row.code };
  }

  /**
   * Quién lo ha canjeado (y cómo), cuánto ha descontado, los cobros que lo
   * llevaron con su vía (mejora 7) y el resultado del cupón.
   */
  async redemptions(id: string): Promise<PlatformCouponRedemptionsDto> {
    await this.findOrThrow(id);
    const [rows, totals, payments, results] = await Promise.all([
      this.admin.platformCouponRedemption.findMany({
        where: { couponId: id },
        orderBy: { createdAt: 'desc' },
        take: 500,
        include: { tenant: { select: { name: true } } },
      }),
      this.admin.platformCouponRedemption.aggregate({
        where: { couponId: id },
        _sum: { discount: true },
        _count: { _all: true },
      }),
      this.admin.tenantSubscriptionPayment.findMany({
        where: { couponId: id },
        orderBy: { createdAt: 'desc' },
        take: 500,
        select: {
          id: true,
          tenantId: true,
          provider: true,
          amount: true,
          discount: true,
          paidAt: true,
          status: true,
          voidedAt: true,
          refundedAmount: true,
          tenant: { select: { name: true } },
        },
      }),
      this.results(id),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        source: REDEMPTION_SOURCES.has(r.source as CouponRedemptionSource)
          ? (r.source as CouponRedemptionSource)
          : 'manual',
        discount: r.discount == null ? null : Number(r.discount),
        createdAt: r.createdAt.toISOString(),
      })),
      totalDiscount: round2(Number(totals._sum.discount ?? 0)),
      tenants: totals._count._all,
      payments: payments.map((p) => ({
        id: p.id,
        tenantId: p.tenantId,
        tenantName: p.tenant.name,
        provider: p.provider,
        amount: Number(p.amount),
        discount: Number(p.discount ?? 0),
        paidAt: p.paidAt?.toISOString() ?? null,
        status: p.status,
        reversed:
          !!p.voidedAt ||
          p.status === 'failed' ||
          p.status === 'refunded' ||
          Number(p.refundedAmount) > 0,
      })),
      results: results.get(id) ?? NO_RESULTS,
    };
  }

  // ==========================================================================
  // Canje y cupón asignado a la suscripción
  // ==========================================================================

  /**
   * Comprueba que un cupón se puede canjear (activo, en fechas, con usos, para
   * ese plan y, si es «un uso por tenant», sin canjear antes por ese tenant).
   * Un cupón que el tenant ya tiene asignado vale aunque esté desactivado o
   * caducado (decisión 4). Lanza 400 con el motivo.
   */
  async resolveRedeemable(
    code: string,
    ctx: { tenantId?: string | null; planId?: string | null; db?: Tx | PrismaAdminService } = {},
  ): Promise<PlatformCoupon> {
    const db = ctx.db ?? this.admin;
    const normalized = normalizeCouponCode(code);
    const coupon = await db.platformCoupon.findUnique({ where: { code: normalized } });
    if (!coupon) throw couponInvalid();
    if (ctx.tenantId) {
      const sub = await db.tenantSubscription.findUnique({
        where: { tenantId: ctx.tenantId },
        select: { couponId: true },
      });
      if (sub?.couponId === coupon.id) {
        this.assertForPlan(coupon, ctx.planId);
        return coupon;
      }
    }
    if (!coupon.isActive) throw couponInvalid();
    const now = Date.now();
    if (coupon.validUntil && coupon.validUntil.getTime() < now) {
      throw new BadRequestException({ code: 'coupon_expired', message: 'El cupón ha caducado.' });
    }
    if (coupon.validFrom && coupon.validFrom.getTime() > now) {
      throw new BadRequestException({
        code: 'coupon_not_yet_valid',
        message: 'El cupón todavía no se puede usar.',
      });
    }
    this.assertForPlan(coupon, ctx.planId);
    const previous = ctx.tenantId
      ? await db.platformCouponRedemption.findUnique({
          where: { couponId_tenantId: { couponId: coupon.id, tenantId: ctx.tenantId } },
          select: { id: true },
        })
      : null;
    if (previous && coupon.oncePerTenant) {
      throw new BadRequestException({
        code: 'coupon_already_used',
        message: 'Este tenant ya ha usado el cupón.',
      });
    }
    // Un tenant que ya lo canjeó no gasta otro uso.
    if (!previous && coupon.maxUses != null && coupon.usedCount >= coupon.maxUses) {
      throw new BadRequestException({
        code: 'coupon_exhausted',
        message: 'El cupón ha alcanzado su número máximo de usos.',
      });
    }
    return coupon;
  }

  /**
   * Asigna un cupón a la suscripción de un tenant (lo canjea). Si ya lo tiene,
   * no hace nada; si tenía otro, lo sustituye (un cupón por suscripción). El
   * canje cuenta un uso de forma atómica (`used_count < max_uses`). Dentro de
   * una transacción si se pasa `tx`.
   */
  async assignToTenant(
    tenantId: string,
    code: string,
    opts: {
      tx?: Tx;
      /**
       * Cómo se canjea: `admin` (estado de cuenta), `self` (el tenant en
       * Suscripción), `offer` (al aceptar una propuesta), `manual` (al registrar
       * un pago a mano) o `stripe` (Checkout o cambio de plan).
       */
      source: CouponRedemptionSource;
      /** Desde cuándo descuenta (null = desde la primera cuota que lo lleve). */
      startsAt?: Date | null;
      /** Plan con el que se comprueba (por defecto, el de la suscripción). */
      planId?: string | null;
    },
  ): Promise<AssignedCoupon> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      tenantId,
      'asignar un cupón a una suscripción de Stripe',
    );
    const run = async (tx: Tx): Promise<AssignedCoupon> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`coupon:${tenantId}`}::text))`;
      const sub = await tx.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planId: true, couponId: true, couponRedemptionId: true, couponMonths: true },
      });
      if (!sub) {
        throw new NotFoundException({
          code: 'subscription_not_found',
          message: 'El tenant no tiene una suscripción.',
        });
      }
      const coupon = await this.resolveRedeemable(code, {
        tenantId,
        planId: opts.planId ?? sub.planId,
        db: tx,
      });
      if (sub.couponId === coupon.id && sub.couponRedemptionId) {
        return assignedOf(coupon, sub.couponMonths, sub.couponRedemptionId, false);
      }
      let redemption = await tx.platformCouponRedemption.findUnique({
        where: { couponId_tenantId: { couponId: coupon.id, tenantId } },
        select: { id: true },
      });
      if (!redemption) {
        const affected = await tx.$executeRaw`
          UPDATE platform_coupons
          SET used_count = used_count + 1, updated_at = now()
          WHERE id = ${coupon.id}::uuid
            AND (max_uses IS NULL OR used_count < max_uses)`;
        if (affected === 0) {
          throw new BadRequestException({
            code: 'coupon_exhausted',
            message: 'El cupón ha alcanzado su número máximo de usos.',
          });
        }
        redemption = await tx.platformCouponRedemption.create({
          data: {
            couponId: coupon.id,
            tenantId,
            source: opts.source,
            discount: 0,
          },
          select: { id: true },
        });
      }
      const months = couponDurationMonths(coupon);
      await tx.tenantSubscription.update({
        where: { tenantId },
        data: {
          couponId: coupon.id,
          couponRedemptionId: redemption.id,
          couponMonths: months,
          couponStartsAt: opts.startsAt ?? null,
          couponAssignedAt: new Date(),
        },
      });
      return assignedOf(coupon, months, redemption.id, true);
    };
    return opts.tx ? run(opts.tx) : this.admin.$transaction(run);
  }

  /** Quita el cupón asignado a un tenant (no devuelve el uso: ya se canjeó). */
  async removeFromTenant(tenantId: string): Promise<{ removed: boolean; code: string | null }> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { couponId: true, stripeSubscriptionId: true, coupon: { select: { code: true } } },
    });
    if (!sub?.couponId) return { removed: false, code: null };
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      tenantId,
      'quitar el cupón de la suscripción de Stripe',
    );
    // En Stripe, la suscripción deja de llevar el descuento.
    if (sub.stripeSubscriptionId && this.stripeGateway.isConfigured()) {
      try {
        await this.stripeGateway
          .getClient()
          .subscriptions.update(sub.stripeSubscriptionId, { discounts: [] });
      } catch (err) {
        this.logger.warn(`No se pudo quitar el cupón en Stripe (${tenantId}): ${String(err)}`);
      }
    }
    await this.admin.tenantSubscription.update({
      where: { tenantId },
      data: {
        couponId: null,
        couponRedemptionId: null,
        couponMonths: null,
        couponStartsAt: null,
        couponAssignedAt: null,
      },
    });
    return { removed: true, code: sub.coupon?.code ?? null };
  }

  /**
   * Un cobro aplicó el cupón asignado: suma su descuento al canje y, si aún no
   * había empezado, fija desde cuándo cuentan sus meses (el inicio del periodo
   * que paga).
   */
  async recordApplied(
    tx: Tx,
    args: { tenantId: string; couponId: string; discount: number; periodStart: Date },
  ): Promise<void> {
    const sub = await tx.tenantSubscription.findUnique({
      where: { tenantId: args.tenantId },
      select: { couponId: true, couponStartsAt: true },
    });
    if (sub?.couponId === args.couponId && !sub.couponStartsAt) {
      await tx.tenantSubscription.update({
        where: { tenantId: args.tenantId },
        data: { couponStartsAt: args.periodStart },
      });
    }
    if (args.discount > 0) {
      await tx.platformCouponRedemption.updateMany({
        where: { couponId: args.couponId, tenantId: args.tenantId },
        data: { discount: { increment: args.discount } },
      });
    }
  }

  /**
   * Un cobro con cupón se anula o lo devuelve el banco: su descuento sale del
   * canje. El uso no se devuelve (el canje sigue: el cupón sigue asignado).
   */
  async reverseApplied(
    tx: Tx | PrismaAdminService,
    payment: { tenantId: string; couponId: string | null; discount: unknown },
  ): Promise<void> {
    const discount = Number(payment.discount ?? 0);
    if (!payment.couponId || !(discount > 0)) return;
    await tx.$executeRaw`
      UPDATE platform_coupon_redemptions
      SET discount = GREATEST(0, COALESCE(discount, 0) - ${discount}::numeric)
      WHERE coupon_id = ${payment.couponId}::uuid AND tenant_id = ${payment.tenantId}::uuid`;
  }

  /**
   * Al cambiar de plan: si el cupón asignado no vale para el plan nuevo, deja
   * de aplicarse (también en Stripe) y se quita de la suscripción.
   */
  async reconcileAfterPlanChange(tenantId: string): Promise<void> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: { planId: true, coupon: { select: { planIds: true } } },
    });
    if (!sub?.coupon || sub.coupon.planIds.length === 0) return;
    if (sub.coupon.planIds.includes(sub.planId)) return;
    await this.removeFromTenant(tenantId);
  }

  // ==========================================================================
  // Stripe
  // ==========================================================================

  /**
   * Cupón de Stripe para aplicar el cupón a una suscripción de Stripe con las
   * mismas reglas que las demás vías (decisiones 1-2):
   *  - Solo descuenta el plan y los trasteros de más (`applies_to` con sus
   *    productos), nunca los extras.
   *  - Mensual: el espejo del cupón (`syncStripe`): «primeras N cuotas» =
   *    `repeating` N meses; para siempre = `forever`; el fijo es su importe por
   *    cada factura mensual.
   *  - Anual con meses contados o importe fijo: un cupón de importe para esa
   *    anualidad calculado con el cálculo único (`once`, o `forever` si es fijo
   *    para siempre: 12 meses de su importe cada año).
   * Con precios «+IVA» Stripe descuenta antes del impuesto: el importe va sin IVA.
   */
  async stripeCouponForSubscription(
    coupon: PlatformCoupon,
    args: {
      cycle: ChargeCycle;
      plan: {
        name: string;
        priceMonthly: unknown;
        priceYearly: unknown;
        includedUnits?: number | null;
      };
      extraUnits?: number;
      /** Precio del trastero de más congelado en la suscripción (decisión 14). */
      extraUnitPrice?: number | null;
    },
  ): Promise<string | null> {
    if (!this.stripeGateway.isConfigured()) return null;
    const months = couponDurationMonths(coupon);
    if (args.cycle === 'monthly' || (coupon.discountType === 'percentage' && months == null)) {
      return coupon.stripeCouponId;
    }
    const pricing = await platformPricing(this.admin);
    const unitPrice = args.extraUnitPrice ?? (await this.extraUnitPrice());
    const charge = computeSubscriptionCharge({
      plan: {
        name: args.plan.name,
        priceMonthly: Number(args.plan.priceMonthly) || 0,
        priceYearly: Number(args.plan.priceYearly) || 0,
        includedUnits: args.plan.includedUnits ?? null,
      },
      cycle: 'yearly',
      extraUnits: args.extraUnits ? { quantity: args.extraUnits, unitPrice } : null,
      coupon: {
        code: coupon.code,
        discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
        discountValue: Number(coupon.discountValue),
        monthsLeft: months,
      },
      pricing,
    });
    const amount = pricing.includeVat ? charge.discount : charge.discountNet;
    if (!(amount > 0)) return null;
    try {
      const products = await this.stripePlanProducts();
      const created = await this.stripeGateway.getClient().coupons.create({
        name: `${coupon.code} (anual)`,
        amount_off: Math.round(amount * 100),
        currency: 'eur',
        duration: months == null ? 'forever' : 'once',
        ...(products.length > 0 ? { applies_to: { products } } : {}),
        metadata: { platformCouponId: coupon.id, cycle: 'yearly' },
      });
      return created.id;
    } catch (err) {
      this.logger.warn(`No se pudo crear el cupón anual ${coupon.code} en Stripe: ${String(err)}`);
      return null;
    }
  }

  /**
   * Mantiene el espejo del cupón en Stripe (para el Checkout y el cambio de
   * plan mensuales). Sin Stripe configurado no hace nada: el cupón vale por
   * las demás vías. Sin `max_redemptions`: los canjes los cuenta la app
   * (decisión 3: usos = tenants). Desactivarlo borra el espejo (Stripe no lo
   * quita de las suscripciones que ya lo llevan: decisión 4).
   */
  private async syncStripe(row: PlatformCoupon, recreate: boolean): Promise<PlatformCoupon> {
    if (!this.stripeGateway.isConfigured()) return row;
    if (!row.isActive) {
      if (!row.stripeCouponId) return row;
      await this.deleteStripeCoupon(row.stripeCouponId);
      return this.admin.platformCoupon.update({
        where: { id: row.id },
        data: { stripeCouponId: null },
      });
    }
    if (row.stripeCouponId && !recreate) return row;
    try {
      const value = Number(row.discountValue);
      const months = couponDurationMonths(row);
      // El fijo es un importe por mes sobre la cuota del plan: con precios
      // «+IVA» es la base (Stripe aplica el IVA después); con IVA incluido,
      // el importe tal cual.
      const products = await this.stripePlanProducts();
      const created = await this.stripeGateway.getClient().coupons.create({
        name: row.code,
        ...(row.discountType === 'percentage'
          ? { percent_off: Math.min(value, 100) }
          : { amount_off: Math.round(value * 100), currency: 'eur' }),
        ...(months != null
          ? { duration: 'repeating' as const, duration_in_months: months }
          : { duration: 'forever' as const }),
        ...(row.validUntil ? { redeems_by: Math.floor(row.validUntil.getTime() / 1000) } : {}),
        ...(products.length > 0 ? { applies_to: { products } } : {}),
        metadata: { platformCouponId: row.id },
      });
      await this.deleteStripeCoupon(row.stripeCouponId);
      return this.admin.platformCoupon.update({
        where: { id: row.id },
        data: { stripeCouponId: created.id },
      });
    } catch (err) {
      this.logger.warn(`No se pudo crear el cupón ${row.code} en Stripe: ${String(err)}`);
      return row;
    }
  }

  /** Productos de Stripe de los planes y de los trasteros de más (lo que descuenta un cupón). */
  private async stripePlanProducts(): Promise<string[]> {
    const [plans, units] = await Promise.all([
      this.admin.subscriptionPlan.findMany({
        select: { stripePriceId: true, stripePriceIdYearly: true },
      }),
      this.admin.subscriptionAddon.findUnique({
        where: { slug: EXTRA_UNITS_ADDON_SLUG },
        select: { stripeProductId: true },
      }),
    ]);
    const prices = plans
      .flatMap((p) => [p.stripePriceId, p.stripePriceIdYearly])
      .filter((p): p is string => !!p);
    const products = new Set<string>();
    if (units?.stripeProductId) products.add(units.stripeProductId);
    for (const id of prices) {
      try {
        const price = await this.stripeGateway.getClient().prices.retrieve(id);
        const product = typeof price.product === 'string' ? price.product : price.product?.id;
        if (product) products.add(product);
      } catch (err) {
        this.logger.warn(`Price ${id} de Stripe no encontrado: ${String(err)}`);
      }
    }
    return [...products];
  }

  private async extraUnitPrice(): Promise<number> {
    const a = await this.admin.subscriptionAddon.findUnique({
      where: { slug: EXTRA_UNITS_ADDON_SLUG },
      select: { priceMonthly: true },
    });
    return Number(a?.priceMonthly ?? 0);
  }

  private async deleteStripeCoupon(id: string | null): Promise<void> {
    if (!id || !this.stripeGateway.isConfigured()) return;
    await this.stripeGateway
      .getClient()
      .coupons.del(id)
      .catch(() => undefined);
  }

  private async findOrThrow(id: string) {
    const row = await this.admin.platformCoupon.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({ code: 'coupon_not_found', message: 'Cupón no encontrado.' });
    }
    return row;
  }

  /** ¿Lo ha canjeado alguien o lo tiene alguna suscripción? */
  private async isRedeemed(id: string, row: { usedCount: number }): Promise<boolean> {
    if (row.usedCount > 0) return true;
    const [uses, assigned] = await Promise.all([
      this.admin.platformCouponRedemption.count({ where: { couponId: id } }),
      this.admin.tenantSubscription.count({ where: { couponId: id } }),
    ]);
    return uses > 0 || assigned > 0;
  }

  private assertForPlan(coupon: PlatformCoupon, planId: string | null | undefined): void {
    if (planId && coupon.planIds.length > 0 && !coupon.planIds.includes(planId)) {
      throw new BadRequestException({
        code: 'coupon_not_for_plan',
        message: 'El cupón no vale para este plan.',
      });
    }
  }
}

/**
 * ¿Ya no le descuenta este cupón? Se le acabaron sus meses, se le quitó o
 * cambió por otro, o ya no vale para su plan.
 */
function couponEndedFor(
  couponId: string,
  sub:
    | {
        planId: string;
        couponId: string | null;
        couponMonths: number | null;
        couponStartsAt: Date | null;
        coupon: { planIds: string[] } | null;
      }
    | undefined,
  now: Date,
): boolean {
  if (!sub || sub.couponId !== couponId) return true;
  if (sub.coupon && sub.coupon.planIds.length > 0 && !sub.coupon.planIds.includes(sub.planId)) {
    return true;
  }
  if (sub.couponMonths == null || !sub.couponStartsAt) return false;
  const ends = couponEndsAt({ months: sub.couponMonths, startsAt: sub.couponStartsAt }, now);
  return !!ends && ends.getTime() <= now.getTime();
}

/** Código tal y como se guarda: sin espacios y en mayúsculas. */
export function normalizeCouponCode(code: string): string {
  return code.replace(/\s+/g, '').toUpperCase();
}

function couponInvalid(): BadRequestException {
  return new BadRequestException({
    code: 'coupon_invalid',
    message: 'El cupón no existe o no está activo.',
  });
}

function codeTaken(): BadRequestException {
  return new BadRequestException({
    code: 'coupon_code_taken',
    message: 'Ya existe un cupón con ese código.',
  });
}

function assignedOf(
  coupon: PlatformCoupon,
  months: number | null,
  redemptionId: string,
  newlyAssigned: boolean,
): AssignedCoupon {
  return {
    couponId: coupon.id,
    code: coupon.code,
    discountType: coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
    discountValue: Number(coupon.discountValue),
    months,
    redemptionId,
    newlyAssigned,
  };
}
