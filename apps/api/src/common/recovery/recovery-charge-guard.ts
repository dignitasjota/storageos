import { ServiceUnavailableException } from '@nestjs/common';

import { recoveryBlocksExternal } from './recovery-gate';

/**
 * Bloqueo de los puntos que INICIAN un cobro real, una sesión de pago o una
 * remesa. Va al principio del método, ANTES de crear ningún registro local
 * pendiente (pago en curso, pedido de TPV, remesa, contador de reintentos) y
 * antes de cualquier llamada al proveedor.
 *
 * Responde 503 con código `recovery_blocked`. Nunca devuelve éxito. Las
 * operaciones que solo REGISTRAN un pago ya cobrado en el banco (registro
 * manual, conciliación, mark-paid) no pasan por aquí.
 */
export function assertRecoveryChargeAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!recoveryBlocksExternal(env)) return;
  throw new ServiceUnavailableException({
    statusCode: 503,
    code: 'recovery_blocked',
    message: `Modo recuperación: no se puede ${action}. No se ha creado nada ni se ha llamado al proveedor. Reintentar más tarde.`,
  });
}

/**
 * Escritura o llamada que modifica una suscripción existente de Stripe (cambio
 * de plan, cupón, cancelación, línea de un extra, precio, modo de cobro). En
 * recuperación se corta antes de tocar nada, local o externo. Las altas nuevas
 * (Checkout) ya tienen su propia guarda.
 */
export function assertRecoveryStripeSubscriptionWriteAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!recoveryBlocksExternal(env)) return;
  throw new ServiceUnavailableException({
    statusCode: 503,
    code: 'recovery_blocked',
    message: `Modo recuperación: no se puede ${action}. La suscripción de Stripe no se modifica durante la recuperación; no se ha escrito nada.`,
  });
}

/**
 * Escritura genérica bloqueada en recuperación (sin cobros ni suscripciones):
 * credenciales de acceso, mandatos SEPA, campañas, reseñas, etc. Mismo código
 * `recovery_blocked` y 503 que el resto de guardas.
 */
export function assertRecoveryWriteAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!recoveryBlocksExternal(env)) return;
  throw new ServiceUnavailableException({
    statusCode: 503,
    code: 'recovery_blocked',
    message: `Modo recuperación: no se puede ${action}. No se ha escrito nada. Reintentar más tarde.`,
  });
}
