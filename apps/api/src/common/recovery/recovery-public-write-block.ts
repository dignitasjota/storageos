import { Logger } from '@nestjs/common';

import { recoveryBlocksExternal } from './recovery-gate';

import type { NextFunction, Request, Response } from 'express';

/**
 * Escrituras sin sesión de personal (públicas y del área de clientes) que
 * disparan comunicaciones, automatizaciones, avisos, llamadas externas o
 * acciones físicas. En recuperación se cortan antes de leer el cuerpo y de
 * escribir nada (503). Inventario y decisión por endpoint en
 * docs/DEPLOYMENT.md §309.
 *
 * Express no distingue mayúsculas y admite la barra final: los patrones usan
 * la bandera `i` y `/?` para que no se puedan esquivar así.
 */
const PUBLIC_WRITE_BLOCKED: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/(v1\/)?public\/support-rating\/[^/]+\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/platform-nps\/[^/]+\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/reviews\/[^/]+\/?$/i },
  { method: 'GET', path: /^\/(v1\/)?public\/campaign-click\/[^/]+\/?$/i },
  { method: 'GET', path: /^\/(v1\/)?public\/offers\/[^/]+\/open\/?$/i },
  { method: 'GET', path: /^\/(v1\/)?public\/sales\/[^/]+\/open\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/sepa-mandates\/[^/]+\/sign\/?$/i },
  // Alta de negocios nuevos (bienvenida, leads de la plataforma, conversiones).
  { method: 'POST', path: /^\/(v1\/)?auth\/register\/?$/i },
  // Captación: contactos, leads, reservas, lista de espera y chat con IA.
  { method: 'POST', path: /^\/(v1\/)?platform-contact\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/landing\/[^/]+\/contact\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/landing\/[^/]+\/(promo|blog)\/[^/]+\/lead\/?$/i },
  {
    method: 'POST',
    path: /^\/(v1\/)?public\/landing\/[^/]+\/chat(\/(stream|handoff|contact|book|new|feedback))?\/?$/i,
  },
  { method: 'POST', path: /^\/(v1\/)?public\/widget\/[^/]+\/leads\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/move-in\/book\/[^/]+(\/lead)?\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/waitlist\/[^/]+\/?$/i },
  { method: 'POST', path: /^\/(v1\/)?public\/waitlist\/interest\/[^/]+\/?$/i },
];

/**
 * Área de clientes: se deniega TODA escritura salvo esta lista (entrada y
 * recuperación de acceso, preferencias sin efectos y lo necesario para leer y
 * firmar). Un endpoint nuevo queda bloqueado mientras no se añada aquí.
 */
const PORTAL_PATH = /^\/(v1\/)?portal(\/|$)/i;
const PORTAL_WRITE_ALLOWED: ReadonlyArray<RegExp> = [
  /^\/(v1\/)?portal\/login\/(request|consume|password|forgot|reset)\/?$/i,
  /^\/(v1\/)?portal\/me\/(password|logout)\/?$/i,
  /^\/(v1\/)?portal\/me\/session\/renew\/?$/i,
  /^\/(v1\/)?portal\/me\/sessions\/close-all\/?$/i,
  /^\/(v1\/)?portal\/email-change\/confirm\/?$/i,
  /^\/(v1\/)?portal\/me\/push\/(subscribe|unsubscribe)\/?$/i,
  /^\/(v1\/)?portal\/me\/(preferences|interest)\/?$/i,
  /^\/(v1\/)?portal\/me\/(contracts|annexes)\/[^/]+\/sign-link\/?$/i,
  /^\/(v1\/)?portal\/me\/contracts\/[^/]+\/general-terms\/?$/i,
  /^\/(v1\/)?portal\/me\/units\/[^/]+\/quote\/?$/i,
];
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const RECOVERY_PUBLIC_WRITE_RETRY_AFTER_SECONDS = 3600;

const logger = new Logger('RecoveryPublicWriteGuard');

export function isRecoveryBlockedPublicWrite(method: string, path: string): boolean {
  // Nest atiende HEAD con el manejador GET: escribe lo mismo, se trata igual.
  const upper = method.toUpperCase();
  const m = upper === 'HEAD' ? 'GET' : upper;
  if (WRITE_METHODS.has(m) && PORTAL_PATH.test(path)) {
    return !PORTAL_WRITE_ALLOWED.some((r) => r.test(path));
  }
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
