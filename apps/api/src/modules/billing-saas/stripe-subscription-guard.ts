import { assertRecoveryStripeSubscriptionWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { recoveryBlocksExternal } from '../../common/recovery/recovery-gate';

import type { PrismaAdminService } from '../database/prisma-admin.service';

/**
 * Guarda de recuperación para cualquier cambio de una suscripción de Stripe
 * ya existente. Debe llamarse ANTES de escribir nada (ni en BD local ni en
 * Stripe). Solo bloquea a tenants con `stripeSubscriptionId`: los de cobro a
 * mano o SEPA se siguen tocando en local.
 */
export async function assertStripeSubscriptionWritableInRecovery(
  admin: PrismaAdminService,
  tenantId: string,
  action: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!recoveryBlocksExternal(env)) return;
  const sub = await admin.tenantSubscription.findUnique({
    where: { tenantId },
    select: { stripeSubscriptionId: true },
  });
  if (sub?.stripeSubscriptionId) {
    assertRecoveryStripeSubscriptionWriteAllowed(action, env);
  }
}
