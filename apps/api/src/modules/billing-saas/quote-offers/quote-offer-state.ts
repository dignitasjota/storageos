import { chargeCycleFor, quoteOfferContracted, type QuoteOfferSnapshot } from '@storageos/shared';

import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';
import type { QuoteOfferState } from '@storageos/shared';

type Db = Pick<PrismaAdminService, 'tenantSubscription' | 'tenantSubscriptionAddon'>;

/**
 * Lo que tiene hoy la suscripción, comparable con una propuesta: plan, ciclo
 * con el que se cobra, cupón asignado (si vale para su plan) y extras (sin los
 * internos ni los suspendidos). null si no tiene suscripción.
 */
export async function currentQuoteState(
  admin: Db,
  tenantId: string,
): Promise<QuoteOfferState | null> {
  const [sub, addons] = await Promise.all([
    admin.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        planId: true,
        billingCycle: true,
        billingMode: true,
        planPriceYearly: true,
        plan: { select: { priceYearly: true, includedUnits: true } },
        coupon: { select: { code: true, planIds: true } },
      },
    }),
    admin.tenantSubscriptionAddon.findMany({
      where: { tenantId, suspendedAt: null, addon: { isSystem: false } },
      select: { addonId: true, quantity: true },
    }),
  ]);
  if (!sub) return null;
  const coupon =
    sub.coupon && (sub.coupon.planIds.length === 0 || sub.coupon.planIds.includes(sub.planId))
      ? sub.coupon.code
      : null;
  return {
    planId: sub.planId,
    // SEPA y la tarjeta guardada cobran siempre la mensual.
    cycle: chargeCycleFor(
      {
        priceYearly: Number(sub.planPriceYearly ?? sub.plan.priceYearly ?? 0),
        includedUnits: sub.plan.includedUnits,
      },
      sub.billingMode === 'sepa' || sub.billingMode === 'redsys' ? 'monthly' : sub.billingCycle,
    ),
    couponCode: coupon,
    addons: addons.map((a) => ({ addonId: a.addonId, quantity: a.quantity })),
  };
}

/** Lo que propone una propuesta guardada (con su foto o, en las antiguas, sus campos). */
export function offerState(row: {
  planId: string;
  cycle: string;
  couponCode: string | null;
  addons: Prisma.JsonValue;
  snapshot: Prisma.JsonValue;
}): QuoteOfferState {
  const snap = row.snapshot as unknown as QuoteOfferSnapshot | null;
  const addons = snap
    ? snap.addons.map((a) => ({ addonId: a.addonId, quantity: a.quantity }))
    : Array.isArray(row.addons)
      ? (row.addons as { addonId: string; quantity: number }[])
      : [];
  return {
    planId: row.planId,
    cycle: row.cycle === 'yearly' ? 'yearly' : 'monthly',
    couponCode: row.couponCode,
    addons,
  };
}

/**
 * Decisión 10 del dueño: una propuesta se da por aceptada sola solo si el
 * tenant ha contratado EXACTAMENTE lo propuesto (plan, ciclo, extras y cupón)
 * y no lo tenía ya al enviarla. La llaman el Checkout de Stripe, el cambio de
 * plan y el pago a mano; un cobro de lo de siempre no acepta nada. Las demás
 * abiertas del tenant quedan sustituidas. Best-effort.
 */
export async function acceptContractedQuoteOffers(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<number> {
  const current = await currentQuoteState(admin, tenantId);
  if (!current) return 0;
  const now = new Date();
  const open = await admin.platformQuoteOffer.findMany({
    where: {
      tenantId,
      status: 'sent',
      OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
    },
    select: {
      id: true,
      planId: true,
      cycle: true,
      couponCode: true,
      addons: true,
      snapshot: true,
    },
    orderBy: { createdAt: 'desc' },
  });
  const match = open.find((o) => {
    const snap = o.snapshot as unknown as QuoteOfferSnapshot | null;
    return quoteOfferContracted(offerState(o), current, snap?.from ?? null);
  });
  if (!match) return 0;
  const { count } = await admin.platformQuoteOffer.updateMany({
    where: { id: match.id, status: 'sent' },
    data: { status: 'accepted', resolvedAt: now },
  });
  if (count > 0) {
    await admin.platformQuoteOffer.updateMany({
      where: { tenantId, status: 'sent', id: { not: match.id } },
      data: { status: 'superseded', resolvedAt: now },
    });
  }
  return count;
}
