import { Logger } from '@nestjs/common';

import { recoveryBlocksExternal } from './recovery-gate';

import type { NextFunction, Request, Response } from 'express';

/**
 * Acceso físico en recuperación (`RECOVERY_WORKER_MODE=true`).
 *
 * Se cortan antes de leer el cuerpo y de escribir nada:
 *  - Todas las rutas POST de `/gateway/*` (el gateway de accesos sube eventos,
 *    resultados, inventario, alertas, estado, altas y mantenimiento).
 *  - GET de `/gateway/maintenance` y `/gateway/releases/*` (estado operativo y
 *    versiones de software).
 *  - POST `/access/heartbeat` (latido de equipos: escribe estado de dispositivo).
 *
 * `GET /gateway/config` y `GET /gateway/orders` no se bloquean aquí: el sondeo
 * de pedidos ya devuelve lista vacía en recuperación (gateway-agent.service.ts).
 *
 * 503 con `Retry-After`. Nunca 200 falso ni registro de la petición.
 */
const GATEWAY_POST = /^\/(v1\/)?gateway(\/|$)/i;
const GATEWAY_GET_BLOCKED = /^\/(v1\/)?gateway\/(maintenance(\/|$)|releases\/)/i;
const HEARTBEAT = /^\/(v1\/)?access\/heartbeat\/?$/i;

export const RECOVERY_ACCESS_RETRY_AFTER_SECONDS = 3600;

const logger = new Logger('RecoveryAccessGuard');

export function isRecoveryBlockedAccessRequest(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'POST' && (GATEWAY_POST.test(path) || HEARTBEAT.test(path))) return true;
  if (m === 'GET' && GATEWAY_GET_BLOCKED.test(path)) return true;
  return false;
}

/** Middleware temprano (antes de parsers). No registra cuerpo ni cabeceras. */
export function recoveryAccessBlockGuard(
  req: Pick<Request, 'method' | 'path'>,
  res: Response,
  next: NextFunction,
): void {
  if (!recoveryBlocksExternal() || !isRecoveryBlockedAccessRequest(req.method, req.path)) {
    next();
    return;
  }
  logger.warn(`recovery_access_blocked ${req.method} ${req.path}`);
  res.setHeader('Retry-After', String(RECOVERY_ACCESS_RETRY_AFTER_SECONDS));
  res.status(503).json({
    statusCode: 503,
    code: 'recovery_blocked',
    message:
      'Modo recuperación: el acceso físico no se gestiona durante la recuperación. Reintentar más tarde.',
  });
}
