import type { NextFunction, Request, Response } from 'express';

/**
 * Modo recuperación de solo lectura (`RECOVERY_READ_ONLY=true`).
 *
 * Mientras la API se recupera, ninguna petición que cambie datos ni llame a
 * terceros debe ejecutarse: cobros, correos, envíos a la AEAT, webhooks de
 * pasarelas, reservas públicas, cambios de precio, anonimizaciones…
 *
 * Solo pasan las lecturas (GET/HEAD/OPTIONS) y, para poder entrar al panel,
 * las rutas de inicio de sesión y renovación de sesión. El acceso físico de los
 * terminales (`/access/verify`, `/gateway`) se corta: abre puertas, consume usos
 * y escribe en el registro. Los GET que escriben tienen su propia guarda
 * (`recoveryBlocksExternal`), que también se activa con esta variable.
 *
 * Todo lo demás responde `503` con `Retry-After`. Un webhook NO se da por
 * procesado con `200`: el proveedor reintenta más tarde.
 */

/** Rutas que cambian datos pero son necesarias para entrar. */
const WRITE_ALLOWED: readonly RegExp[] = [
  /^\/(v1\/)?auth\/(login|refresh|logout|2fa\/challenge)$/,
  /^\/(v1\/)?admin\/auth\/(login|refresh|logout|2fa\/challenge)$/,
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isRecoveryWriteAllowed(method: string, path: string): boolean {
  if (READ_METHODS.has(method.toUpperCase())) return true;
  return WRITE_ALLOWED.some((re) => re.test(path));
}

/**
 * `RECOVERY_READ_ONLY` con la misma regla fail-closed que
 * `DISABLE_SCHEDULED_TASKS`: ausente o vacía = desactivado; cualquier valor
 * distinto de `false` = activo.
 */
export function recoveryReadOnlyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.RECOVERY_READ_ONLY;
  if (raw === undefined || raw === '') return false;
  return raw !== 'false';
}

export const RECOVERY_READ_ONLY_ENABLED: boolean = recoveryReadOnlyEnabled();

export function recoveryReadOnlyGuard(req: Request, res: Response, next: NextFunction): void {
  if (isRecoveryWriteAllowed(req.method, req.path)) {
    next();
    return;
  }
  res.setHeader('Retry-After', '3600');
  res.status(503).json({
    statusCode: 503,
    code: 'recovery_read_only',
    message:
      'Servicio en modo recuperación de solo lectura: esta operación no se ha ejecutado. Reintentar más tarde.',
  });
}
