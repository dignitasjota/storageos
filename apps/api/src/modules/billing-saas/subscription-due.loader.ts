import { isSepaMandateExpired } from '@storageos/shared';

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
  plan: { select: { name: true, priceMonthly: true, priceYearly: true } },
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
          addon: { select: { name: true, isSystem: true } },
        },
      },
    },
  },
} satisfies Prisma.TenantSubscriptionInclude;

export type DueSubscriptionRow = Prisma.TenantSubscriptionGetPayload<{
  include: typeof DUE_SUBSCRIPTION_INCLUDE;
}>;

/** Datos de cobro de varios tenants (cupones, remesas SEPA, tarjeta de Redsys). */
export interface DueContext {
  pricing: PlatformPricing;
  coupons: Map<string, DueCouponInput>;
  sepa: Map<string, DueSepaInput>;
  redsys: Map<string, DueRedsysInput>;
}

/**
 * Cupón vigente de cada tenant: el de su último uso, si aún le quedan cuotas
 * (las «primeras N cuotas» o «un solo uso» se cuentan por los usos del
 * tenant) y vale para su plan. Un cupón «para siempre» sigue vigente.
 */
async function loadCoupons(
  admin: PrismaAdminService,
  tenantIds: string[],
  planByTenant: Map<string, string>,
): Promise<Map<string, DueCouponInput>> {
  const out = new Map<string, DueCouponInput>();
  if (tenantIds.length === 0) return out;
  const last = await admin.platformCouponRedemption.findMany({
    where: { tenantId: { in: tenantIds } },
    orderBy: [{ tenantId: 'asc' }, { createdAt: 'desc' }],
    distinct: ['tenantId'],
    select: {
      tenantId: true,
      coupon: {
        select: {
          id: true,
          code: true,
          discountType: true,
          discountValue: true,
          durationMonths: true,
          oncePerTenant: true,
          planIds: true,
        },
      },
    },
  });
  if (last.length === 0) return out;
  const used = await admin.platformCouponRedemption.groupBy({
    by: ['tenantId', 'couponId'],
    where: {
      tenantId: { in: last.map((l) => l.tenantId) },
      couponId: { in: [...new Set(last.map((l) => l.coupon.id))] },
    },
    _count: { _all: true },
  });
  for (const l of last) {
    const c = l.coupon;
    const planId = planByTenant.get(l.tenantId);
    if (c.planIds.length > 0 && planId && !c.planIds.includes(planId)) continue;
    const perTenant = c.durationMonths ?? (c.oncePerTenant ? 1 : null);
    const n = used.find((u) => u.tenantId === l.tenantId && u.couponId === c.id)?._count._all ?? 0;
    const remaining = perTenant == null ? null : Math.max(0, perTenant - n);
    if (remaining === 0) continue;
    out.set(l.tenantId, {
      code: c.code,
      couponId: c.id,
      discountType: c.discountType,
      discountValue: Number(c.discountValue),
      remainingPeriods: remaining,
    });
  }
  return out;
}

/** Carga lo necesario para calcular la deuda de estas suscripciones. */
export async function loadDueContext(
  admin: PrismaAdminService,
  subs: { tenantId: string; planId: string; currentPeriodEnd: Date; billingMode: string }[],
): Promise<DueContext> {
  const tenantIds = subs.map((s) => s.tenantId);
  const sepaTenants = subs.filter((s) => s.billingMode === 'sepa').map((s) => s.tenantId);
  const redsysSubs = subs.filter((s) => s.billingMode === 'redsys');
  const [pricing, coupons, mandates, items, cards, orders] = await Promise.all([
    platformPricing(admin),
    loadCoupons(admin, tenantIds, new Map(subs.map((s) => [s.tenantId, s.planId]))),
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
  return { pricing, coupons, sepa, redsys };
}

/** Pasa una fila de `DUE_SUBSCRIPTION_INCLUDE` a la entrada del cálculo. */
export function dueInputOf(row: DueSubscriptionRow, ctx: DueContext): SubscriptionDueInput {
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
    plan: row.plan,
    addons: row.tenant.subscriptionAddons.map((a) => ({
      id: a.id,
      name: a.addon.name,
      priceMonthly: a.priceMonthly,
      quantity: a.quantity,
      billingMode: a.billingMode,
      nextChargeAt: a.nextChargeAt,
      suspendedAt: a.suspendedAt,
      cancelledAt: a.cancelledAt,
      isSystem: a.addon.isSystem,
    })),
    coupon: ctx.coupons.get(row.tenantId) ?? null,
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
