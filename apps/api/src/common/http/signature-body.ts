import { SIGNATURE_REQUEST_BODY_LIMIT } from '@storageos/shared';
import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * Rutas que reciben una firma dibujada (data URL dentro del JSON). El resto de
 * la API se queda con el límite de 100 KB de Express; estas admiten
 * `SIGNATURE_REQUEST_BODY_LIMIT` para que una firma real nunca falle por tamaño:
 *
 *   - firma del contrato en el panel (asistida en el local);
 *   - firma del contrato por enlace (reserva online, enlace del equipo);
 *   - firma de un anexo por enlace;
 *   - mandato SEPA del inquilino por enlace;
 *   - mandato SEPA de la plataforma que firma el tenant en su panel.
 *
 * Con o sin `/v1` (en los e2e el reescrito a `/v1` llega después).
 */
export const SIGNATURE_BODY_PATHS = new RegExp(
  '^/(?:v\\d+/)?(?:' +
    [
      'contracts/[^/]+/sign',
      'public/move-in/sign/[^/]+',
      'public/annexes/sign/[^/]+',
      'public/sepa-mandates/[^/]+/sign',
      'settings/saas-billing/sepa-mandate',
    ].join('|') +
    ')/?$',
);

export function isSignatureBodyPath(method: string, url: string): boolean {
  if (method !== 'POST') return false;
  const path = url.split('?')[0] ?? '';
  return SIGNATURE_BODY_PATHS.test(path);
}

/**
 * Parser JSON con el límite de las firmas, solo para esas rutas. Va envuelto:
 * si Nest ve un `jsonParser` ya puesto, no añade el suyo para el resto.
 */
export function signatureJsonParser() {
  const parser = json({ limit: SIGNATURE_REQUEST_BODY_LIMIT });
  return (req: Request, res: Response, next: NextFunction) =>
    isSignatureBodyPath(req.method, req.originalUrl ?? req.url) ? parser(req, res, next) : next();
}
