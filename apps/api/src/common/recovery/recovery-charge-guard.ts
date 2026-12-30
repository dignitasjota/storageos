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
