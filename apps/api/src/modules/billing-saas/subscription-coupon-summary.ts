import { computeSubscriptionCharge } from '@storageos/shared';

import { subscriptionDueOf } from './subscription-due.loader';

import type { PlatformPricing } from './platform-pricing';
import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Lo que descuenta al mes el cupón asignado a la suscripción, en precio de
 * lista (como el «Total mensual» de Suscripción): solo la cuota del plan y sus
 * trasteros de más (decisión 1), con el cálculo único. null sin cupón o si ya
 * no descuenta (meses gastados o no vale para su plan).
 */
export async function subscriptionCouponMonthly(
  admin: PrismaAdminService,
  tenantId: string,
  pricing: PlatformPricing,
  base: { planMonthly: number; extraUnits: number; extraUnitPrice: number; planName: string },
): Promise<{ code: string; discountMonthly: number; endsAt: string | null } | null> {
  const due = await subscriptionDueOf(admin, tenantId, new Date(), { forceMonthly: true });
  const c = due?.coupon;
  if (!c) return null;
  const row = await admin.platformCoupon.findUnique({
    where: { id: c.couponId },
    select: { discountType: true, discountValue: true },
  });
  if (!row) return null;
  const charge = computeSubscriptionCharge({
    plan: { name: base.planName, priceMonthly: base.planMonthly, priceYearly: null },
    cycle: 'monthly',
    extraUnits:
      base.extraUnits > 0 ? { quantity: base.extraUnits, unitPrice: base.extraUnitPrice } : null,
    coupon: {
      code: c.code,
      discountType: row.discountType === 'fixed' ? 'fixed' : 'percentage',
      discountValue: Number(row.discountValue),
      monthsLeft: c.monthsLeft == null ? null : Math.min(1, c.monthsLeft),
    },
    pricing,
  });
  // Precio de lista: con «IVA incluido», el descuento con IVA; con «+ IVA», sin IVA.
  const discount = pricing.includeVat ? charge.discount : charge.discountNet;
  if (!(discount > 0)) return null;
  return {
    code: c.code,
    discountMonthly: discount,
    endsAt: c.endsAt ? c.endsAt.toISOString() : null,
  };
}
