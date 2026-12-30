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

/**
 * Igual que la guarda, para procesos que deben saltarse ese negocio sin fallar
 * (crons, sincronizaciones): true = en recuperación y con suscripción de Stripe.
 */
export async function isStripeSubscriptionFrozenInRecovery(
  admin: PrismaAdminService,
  tenantId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!recoveryBlocksExternal(env)) return false;
  const sub = await admin.tenantSubscription.findUnique({
    where: { tenantId },
    select: { stripeSubscriptionId: true },
  });
  return !!sub?.stripeSubscriptionId;
}
