import {
  EXTRA_UNITS_ADDON_SLUG,
  expandIncludedFeatures,
  isSepaMandateExpired,
  resolvePlanFeatures,
  SEPA_MANDATES_ADDON_SLUG,
} from '@storageos/shared';

import { computeSubscriptionDue, currentRedsysAttempts, type DueCouponInput } from './platform-due';
import { platformPricing, type PlatformPricing } from './platform-pricing';

import type {
  DueRedsysInput,
  DueSepaInput,
  SubscriptionDue,
  SubscriptionDueInput,
} from './platform-due';
import type { PrismaAdminService } from '../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

const DAY_MS = 86_400_000;

/**
 * Lo que hay que cargar de una suscripción para calcular su deuda con
 * `computeSubscriptionDue`. Úsalo como `include` de `tenantSubscription`.
 */
export const DUE_SUBSCRIPTION_INCLUDE = {
  plan: { select: { name: true, priceMonthly: true, priceYearly: true, includedUnits: true } },
  coupon: {
    select: { id: true, code: true, discountType: true, discountValue: true, planIds: true },
  },
  tenant: {
    select: {
      id: true,
      name: true,
      status: true,
      billingExempt: true,
      deletedAt: true,
      trialEndedAt: true,
      cancelScheduledAt: true,
      churnReason: true,
      subscriptionAddons: {
        select: {
          id: true,
          priceMonthly: true,
          quantity: true,
          billingMode: true,
          nextChargeAt: true,
          suspendedAt: true,
          cancelledAt: true,
          cancelAt: true,
          addon: {
            select: { name: true, slug: true, isSystem: true, feature: true, planSlugs: true },
          },
        },
      },
    },
  },
} satisfies Prisma.TenantSubscriptionInclude;

export type DueSubscriptionRow = Prisma.TenantSubscriptionGetPayload<{
  include: typeof DUE_SUBSCRIPTION_INCLUDE;
}>;

/** Datos de cobro de varios tenants (remesas SEPA, tarjeta de Redsys). */
export interface DueContext {
  pricing: PlatformPricing;
  sepa: Map<string, DueSepaInput>;
  redsys: Map<string, DueRedsysInput>;
  /**
   * Planes de las bajadas programadas (decisión M6), por id: las cuotas desde
   * la fecha del cambio ya se calculan con ellos.
   */
  scheduledPlans?: Map<string, ScheduledPlanRow>;
}

/** Plan al que baja una suscripción con un cambio programado. */
export interface ScheduledPlanRow {
  id: string;
  slug: string;
  name: string;
  priceMonthly: unknown;
  priceYearly: unknown;
  includedUnits: number | null;
  tenantFeatures: unknown;
}

/**
 * Cupón asignado de una suscripción (decisiones 2-5): el guardado en
 * `tenant_subscriptions.coupon_*`, no «el del último uso». Desactivarlo o que
 * caduque no lo quita; deja de descontar si no vale para el plan que tiene ahora.
 */
export function assignedCouponOf(row: {
  planId: string;
  couponMonths: number | null;
  couponStartsAt: Date | null;
  coupon: {
    id: string;
    code: string;
    discountType: string;
    discountValue: unknown;
    planIds: string[];
  } | null;
}): DueCouponInput | null {
  const c = row.coupon;
  if (!c) return null;
  if (c.planIds.length > 0 && !c.planIds.includes(row.planId)) return null;
  return {
    code: c.code,
    couponId: c.id,
    discountType: c.discountType,
    discountValue: Number(c.discountValue),
    months: row.couponMonths,
    startsAt: row.couponStartsAt,
  };
}

/** Carga lo necesario para calcular la deuda de estas suscripciones. */
export async function loadDueContext(
  admin: PrismaAdminService,
  subs: {
    tenantId: string;
    planId: string;
    currentPeriodEnd: Date;
    billingMode: string;
    scheduledPlanId?: string | null;
  }[],
): Promise<DueContext> {
  const tenantIds = subs.map((s) => s.tenantId);
  const scheduledIds = [
    ...new Set(subs.map((s) => s.scheduledPlanId).filter((id): id is string => !!id)),
  ];
  const sepaTenants = subs.filter((s) => s.billingMode === 'sepa').map((s) => s.tenantId);
  const redsysSubs = subs.filter((s) => s.billingMode === 'redsys');
  const [pricing, mandates, items, cards, orders, scheduled] = await Promise.all([
    platformPricing(admin),
    sepaTenants.length
      ? admin.platformSepaMandate.findMany({
          where: {
            tenantId: { in: sepaTenants },
            status: 'active',
            signatureStatus: { not: 'pending' },
          },
          select: { tenantId: true, signedAt: true, lastCollectedAt: true },
        })
      : Promise.resolve([]),
    tenantIds.length
      ? admin.platformSepaRemittanceItem.findMany({
          where: {
            tenantId: { in: tenantIds },
            itemStatus: { in: ['pending', 'bounced', 'collected'] },
            // Lo de más de un año ya no cambia lo que se debe hoy.
            remittance: { createdAt: { gte: new Date(Date.now() - 400 * DAY_MS) } },
          },
          select: {
            tenantId: true,
            periodCovered: true,
            itemStatus: true,
            periods: true,
            bouncedAt: true,
            remittance: { select: { createdAt: true } },
          },
        })
      : Promise.resolve([]),
    redsysSubs.length
      ? admin.platformRedsysCard.findMany({
          where: { tenantId: { in: redsysSubs.map((s) => s.tenantId) } },
          select: { tenantId: true },
        })
      : Promise.resolve([]),
    redsysSubs.length
      ? admin.platformRedsysOrder.findMany({
          where: {
            kind: 'auto',
            OR: redsysSubs.map((s) => ({
              tenantId: s.tenantId,
              createdAt: { gte: new Date(s.currentPeriodEnd.getTime() - DAY_MS) },
            })),
          },
          select: { tenantId: true, status: true, createdAt: true, paymentId: true },
          orderBy: [{ createdAt: 'desc' }, { order: 'asc' }],
        })
      : Promise.resolve([]),
    scheduledIds.length
      ? admin.subscriptionPlan.findMany({
          where: { id: { in: scheduledIds } },
          select: {
            id: true,
            slug: true,
            name: true,
            priceMonthly: true,
            priceYearly: true,
            includedUnits: true,
            tenantFeatures: true,
          },
        })
      : Promise.resolve([]),
  ]);
  const sepa = new Map<string, DueSepaInput>();
  const today = new Date().toISOString().slice(0, 10);
  for (const t of tenantIds) {
    const own = items
      .filter((i) => i.tenantId === t)
      .map((i) => ({
        periodCovered: i.periodCovered,
        itemStatus: i.itemStatus,
        periods: i.periods,
        bouncedAt: i.bouncedAt,
        createdAt: i.remittance.createdAt,
      }));
    // Un mandato de 36 meses sin adeudos ya no vale, aunque la tarea diaria aún
    // no lo haya marcado.
    const signed = mandates.some(
      (m) =>
        m.tenantId === t &&
        !isSepaMandateExpired(
          m.lastCollectedAt?.toISOString().slice(0, 10) ?? null,
          m.signedAt.toISOString().slice(0, 10),
          today,
        ),
    );
    if (own.length || signed) sepa.set(t, { mandateSigned: signed, items: own });
  }
  const redsys = new Map<string, DueRedsysInput>();
  for (const s of redsysSubs) {
    redsys.set(s.tenantId, {
      hasCard: cards.some((c) => c.tenantId === s.tenantId),
      attempts: currentRedsysAttempts(orders.filter((o) => o.tenantId === s.tenantId)),
    });
  }
  return { pricing, sepa, redsys, scheduledPlans: new Map(scheduled.map((p) => [p.id, p])) };
}

/** Pasa una fila de `DUE_SUBSCRIPTION_INCLUDE` a la entrada del cálculo. */
export function dueInputOf(row: DueSubscriptionRow, ctx: DueContext): SubscriptionDueInput {
  const input = currentDueInputOf(row, ctx);
  const scheduled =
    row.scheduledPlanId && !row.stripeSubscriptionId
      ? ctx.scheduledPlans?.get(row.scheduledPlanId)
      : undefined;
  return scheduled ? withScheduledPlan(input, row, scheduled) : input;
}

/**
 * Bajada de plan programada (decisión M6): el periodo pagado ya está cobrado y
 * cualquier cuota que se calcule es de un periodo que empieza en la fecha del
 * cambio o después, así que se calcula con el plan nuevo (precio de su
 * catálogo, que es el que se congelará al aplicarlo), su ciclo, sin los extras
 * que el plan nuevo incluye o no admite y sin un cupón que no vale para él.
 */
function withScheduledPlan(
  input: SubscriptionDueInput,
  row: DueSubscriptionRow,
  plan: ScheduledPlanRow,
): SubscriptionDueInput {
  const features = new Set<string>(expandIncludedFeatures(resolvePlanFeatures(plan)));
  const fits = (planSlugs: string[]) => planSlugs.length === 0 || planSlugs.includes(plan.slug);
  const kept = new Set(
    row.tenant.subscriptionAddons
      .filter((a) =>
        a.addon.slug === SEPA_MANDATES_ADDON_SLUG
          ? // El tramo de domiciliaciones se vuelve a contar con el plan nuevo antes de cobrar.
            true
          : a.addon.isSystem
            ? plan.includedUnits != null
            : !(a.addon.feature && features.has(a.addon.feature)) && fits(a.addon.planSlugs),
      )
      .map((a) => a.id),
  );
  const coupon =
    row.coupon && row.coupon.planIds.length > 0 && !row.coupon.planIds.includes(plan.id)
      ? null
      : input.coupon;
  return {
    ...input,
    billingCycle: row.scheduledBillingCycle === 'yearly' ? 'yearly' : 'monthly',
    plan: {
      name: plan.name,
      priceMonthly: plan.priceMonthly,
      priceYearly: plan.priceYearly,
      includedUnits: plan.includedUnits,
    },
    addons: input.addons.filter((a) => kept.has(a.id)),
    coupon: coupon ?? null,
  };
}

/**
 * La entrada del cálculo con el plan que tiene HOY (sin una bajada programada).
 * Para enseñar «tu cuota de ahora» al lado de la del plan nuevo.
 */
export function currentDueInputOf(row: DueSubscriptionRow, ctx: DueContext): SubscriptionDueInput {
  return {
    tenant: {
      status: row.tenant.status,
      billingExempt: row.tenant.billingExempt,
      deletedAt: row.tenant.deletedAt,
      trialEndedAt: row.tenant.trialEndedAt,
      cancelScheduledAt: row.tenant.cancelScheduledAt,
    },
    status: row.status,
    billingMode: row.billingMode,
    billingCycle: row.billingCycle,
    stripeSubscriptionId: row.stripeSubscriptionId,
    currentPeriodStart: row.currentPeriodStart,
    currentPeriodEnd: row.currentPeriodEnd,
    manualExtensionDays: row.manualExtensionDays,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    cancelRequestedAt: row.cancelRequestedAt,
    // El precio congelado de esta suscripción (decisión 6); el del catálogo si no lo tiene.
    plan: {
      name: row.plan.name,
      priceMonthly: row.planPriceMonthly ?? row.plan.priceMonthly,
      priceYearly: row.planPriceYearly ?? row.plan.priceYearly,
      includedUnits: row.plan.includedUnits,
    },
    addons: row.tenant.subscriptionAddons.map((a) => ({
      id: a.id,
      name: a.addon.name,
      // Trasteros de más: al precio congelado en la suscripción (decisión 14).
      priceMonthly:
        a.addon.slug === EXTRA_UNITS_ADDON_SLUG && row.extraUnitPrice != null
          ? row.extraUnitPrice
          : a.priceMonthly,
      quantity: a.quantity,
      billingMode: a.billingMode,
      nextChargeAt: a.nextChargeAt,
      suspendedAt: a.suspendedAt,
      cancelledAt: a.cancelledAt,
      cancelAt: a.cancelAt,
      isSystem: a.addon.isSystem,
      extraUnits: a.addon.slug === EXTRA_UNITS_ADDON_SLUG,
    })),
    coupon: assignedCouponOf(row),
    sepa: ctx.sepa.has(row.tenantId)
      ? { ...ctx.sepa.get(row.tenantId)!, excluded: !!row.sepaExcludedAt }
      : null,
    redsys: ctx.redsys.get(row.tenantId) ?? null,
  };
}

/** Deuda de varias suscripciones ya cargadas con `DUE_SUBSCRIPTION_INCLUDE`. */
export async function computeDues(
  admin: PrismaAdminService,
  rows: DueSubscriptionRow[],
  now = new Date(),
): Promise<{ ctx: DueContext; dues: Map<string, SubscriptionDue> }> {
  const ctx = await loadDueContext(admin, rows);
  const dues = new Map<string, SubscriptionDue>();
  for (const r of rows)
    dues.set(r.tenantId, computeSubscriptionDue(dueInputOf(r, ctx), now, ctx.pricing));
  return { ctx, dues };
}

/**
 * Deuda de la suscripción de un tenant (null si no tiene). Con `forceMonthly`,
 * la cuota mensual aunque su ciclo sea anual (el TPV y la remesa cobran meses).
 */
export async function subscriptionDueOf(
  admin: PrismaAdminService,
  tenantId: string,
  now = new Date(),
  opts: {
    forceMonthly?: boolean;
    /**
     * Calcula la cuota como si cobrara con ese modo (al guardar la tarjeta, la
     * cuota del cobro automático: con los extras en el mismo cargo).
     */
    asBillingMode?: string;
  } = {},
): Promise<SubscriptionDue | null> {
  const row = await admin.tenantSubscription.findUnique({
    where: { tenantId },
    include: DUE_SUBSCRIPTION_INCLUDE,
  });
  if (!row) return null;
  const ctx = await loadDueContext(admin, [row]);
  const input = dueInputOf(row, ctx);
  if (opts.forceMonthly) input.billingCycle = 'monthly';
  if (opts.asBillingMode) input.billingMode = opts.asBillingMode;
  return computeSubscriptionDue(input, now, ctx.pricing);
}

/**
 * Condición de Prisma de las suscripciones que pueden deber la cuota (la
 * decisión final la toma `computeSubscriptionDue`).
 */
export function maybeOwingWhere(now: Date): Prisma.TenantSubscriptionWhereInput {
  return {
    tenant: { deletedAt: null, billingExempt: false, status: { notIn: ['trial', 'cancelled'] } },
    OR: [
      { status: 'past_due' },
      { status: 'active', billingMode: { not: 'stripe' }, currentPeriodEnd: { lt: now } },
    ],
  };
}
