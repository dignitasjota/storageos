import type { PrismaClient } from '@storageos/database';

/**
 * Deja un cupón de plataforma asignado a la suscripción de un tenant (como si
 * lo hubiera canjeado): el canje y los meses de descuento que le quedan
 * (null = siempre), desde su próxima cuota.
 */
export async function assignPlatformCoupon(
  db: PrismaClient,
  tenantId: string,
  couponId: string,
  months: number | null,
): Promise<void> {
  const redemption = await db.platformCouponRedemption.upsert({
    where: { couponId_tenantId: { couponId, tenantId } },
    create: { couponId, tenantId, source: 'manual', discount: 0 },
    update: {},
  });
  await db.platformCoupon.update({
    where: { id: couponId },
    data: { usedCount: { increment: 1 } },
  });
  await db.tenantSubscription.update({
    where: { tenantId },
    data: {
      couponId,
      couponRedemptionId: redemption.id,
      couponMonths: months,
      couponStartsAt: null,
      couponAssignedAt: new Date(),
    },
  });
}
