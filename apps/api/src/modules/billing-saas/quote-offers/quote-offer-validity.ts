import { quoteOfferInvalidReason, type QuoteOfferInvalidReason } from '@storageos/shared';

import { normalizeCouponCode } from '../platform-coupons.service';

import type { PrismaAdminService } from '../../database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/** Una propuesta abierta revisada: su motivo de antes y el de ahora. */
export interface OfferValidity {
  id: string;
  tenantId: string | null;
  leadId: string | null;
  superAdminId: string | null;
  previous: string | null;
  reason: QuoteOfferInvalidReason | null;
  invalidNotifiedAt: Date | null;
}

/**
 * Revisa si las propuestas abiertas (enviadas y sin caducar) del filtro se
 * pueden seguir aceptando (mejora 3), con las mismas reglas que la aceptación,
 * y guarda el motivo en la propuesta (`invalid_reason`): lo ven el panel admin
 * y el tenant al momento. Si vuelve a valer (p. ej. el cupón se reactiva) se
 * borra. Los avisos los manda la tarea horaria (`QuoteOfferWatchService`).
 */
export async function refreshOfferValidity(
  admin: PrismaAdminService,
  where: Prisma.PlatformQuoteOfferWhereInput = {},
  now = new Date(),
): Promise<OfferValidity[]> {
  const offers = await admin.platformQuoteOffer.findMany({
    where: {
      AND: [where, { status: 'sent', OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] }],
    },
    select: {
      id: true,
      tenantId: true,
      leadId: true,
      superAdminId: true,
      planId: true,
      couponCode: true,
      invalidReason: true,
      invalidNotifiedAt: true,
      plan: { select: { id: true, isActive: true } },
      tenant: { select: { subscription: { select: { planId: true, couponId: true } } } },
    },
    take: 1000,
  });
  if (offers.length === 0) return [];
  const codes = [
    ...new Set(
      offers.map((o) => (o.couponCode ? normalizeCouponCode(o.couponCode) : null)).filter(Boolean),
    ),
  ] as string[];
  const coupons = codes.length
    ? await admin.platformCoupon.findMany({
        where: { code: { in: codes } },
        select: {
          id: true,
          code: true,
          isActive: true,
          validUntil: true,
          maxUses: true,
          usedCount: true,
          planIds: true,
          oncePerTenant: true,
        },
      })
    : [];
  const byCode = new Map(coupons.map((c) => [c.code, c]));
  const tenantIds = [...new Set(offers.map((o) => o.tenantId).filter(Boolean))] as string[];
  const redemptions =
    tenantIds.length && coupons.length
      ? await admin.platformCouponRedemption.findMany({
          where: { tenantId: { in: tenantIds }, couponId: { in: coupons.map((c) => c.id) } },
          select: { tenantId: true, couponId: true },
        })
      : [];
  const redeemed = new Set(redemptions.map((r) => `${r.couponId}:${r.tenantId}`));
  const out: OfferValidity[] = [];
  for (const o of offers) {
    const coupon = o.couponCode ? (byCode.get(normalizeCouponCode(o.couponCode)) ?? null) : null;
    const sub = o.tenant?.subscription ?? null;
    const reason = quoteOfferInvalidReason({
      plan: o.plan,
      tenantPlanId: sub?.planId ?? null,
      couponCode: o.couponCode,
      coupon,
      couponAssigned: !!coupon && sub?.couponId === coupon.id,
      couponRedeemed: !!coupon && !!o.tenantId && redeemed.has(`${coupon.id}:${o.tenantId}`),
      now,
    });
    if (reason !== o.invalidReason) {
      await admin.platformQuoteOffer.updateMany({
        where: { id: o.id, status: 'sent' },
        data: { invalidReason: reason, invalidAt: reason ? now : null },
      });
    }
    out.push({
      id: o.id,
      tenantId: o.tenantId,
      leadId: o.leadId,
      superAdminId: o.superAdminId,
      previous: o.invalidReason,
      reason,
      invalidNotifiedAt: o.invalidNotifiedAt,
    });
  }
  return out;
}
