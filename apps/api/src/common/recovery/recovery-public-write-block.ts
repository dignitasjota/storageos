import { Logger } from '@nestjs/common';

import { recoveryBlocksExternal } from './recovery-gate';

import type { NextFunction, Request, Response } from 'express';

/**
 * Escrituras públicas (sin sesión) que disparan avisos al equipo, eventos de
 * dominio con listeners (automatizaciones, notificaciones, correos) o acciones
 * comerciales. En recuperación se cortan antes de leer el cuerpo.
 *
 * Decisión por endpoint (ver docs/DEPLOYMENT.md, recuperación):
 *  - POST /public/support-rating/:token   → valoración de soporte (aviso al admin).
 *  - POST /public/platform-nps/:token     → NPS (evento nps.low_score y avisos).
 *  - POST /public/reviews/:token          → reseña (review_submitted → automatizaciones).
 *  - GET  /public/campaign-click/:token   → clic de campaña (redirige y registra).
 *  - GET  /public/offers/:id/open         → apertura de propuesta (avisa al comercial).
 *  - GET  /public/sales/:id/open          → apertura de propuesta comercial (idem).
 *  - POST /public/sepa-mandates/:token/sign → firma de mandato nuevo.
 *
 * El alta de mandato y su firma ya tienen guarda en el servicio; esta capa
 * evita además tocar el cuerpo. Lo que NO se bloquea: la baja de comunicaciones
 * (solo marca preferencia en BD, sin comunicación externa) y las lecturas.
 */
const PUBLIC_WRITE_BLOCKED: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/(v1\/)?public\/support-rating\/[^/]+$/ },
  { method: 'POST', path: /^\/(v1\/)?public\/platform-nps\/[^/]+$/ },
  { method: 'POST', path: /^\/(v1\/)?public\/reviews\/[^/]+$/ },
  { method: 'GET', path: /^\/(v1\/)?public\/campaign-click\/[^/]+$/ },
  { method: 'GET', path: /^\/(v1\/)?public\/offers\/[^/]+\/open$/ },
  { method: 'GET', path: /^\/(v1\/)?public\/sales\/[^/]+\/open$/ },
  { method: 'POST', path: /^\/(v1\/)?public\/sepa-mandates\/[^/]+\/sign$/ },
];

export const RECOVERY_PUBLIC_WRITE_RETRY_AFTER_SECONDS = 3600;

const logger = new Logger('RecoveryPublicWriteGuard');

export function isRecoveryBlockedPublicWrite(method: string, path: string): boolean {
  const m = method.toUpperCase();
  return PUBLIC_WRITE_BLOCKED.some((r) => r.method === m && r.path.test(path));
}

/** Middleware temprano (antes de parsers). No registra cuerpo ni cabeceras. */
export function recoveryPublicWriteBlockGuard(
  req: Pick<Request, 'method' | 'path'>,
  res: Response,
  next: NextFunction,
): void {
  if (!recoveryBlocksExternal() || !isRecoveryBlockedPublicWrite(req.method, req.path)) {
    next();
    return;
  }
  logger.warn(`recovery_public_write_blocked ${req.method} ${req.path}`);
  res.setHeader('Retry-After', String(RECOVERY_PUBLIC_WRITE_RETRY_AFTER_SECONDS));
  res.status(503).json({
    statusCode: 503,
    code: 'recovery_blocked',
    message:
      'Modo recuperación: esta acción no se ha registrado ni ha avisado a nadie. Reintentar más tarde.',
  });
}
