import { Logger } from '@nestjs/common';

import { recoveryBlocksExternal } from './recovery-gate';

import type { NextFunction, Request, Response } from 'express';

/**
 * Callbacks de pasarela y de facturación SaaS que cambian el estado de cobros,
 * facturas o suscripciones: Stripe (SaaS y cuentas conectadas), GoCardless
 * (con el `:tenantId` en la ruta) y Redsys (tenant y plataforma).
 *
 * Con `RECOVERY_WORKER_MODE=true` se cortan AQUÍ, antes de leer el cuerpo, de
 * validar la firma y de tocar la base de datos: no se marca el evento como
 * procesado, no se encola nada y no se devuelve un éxito falso. La respuesta
 * 503 con `Retry-After` hace que el proveedor reintente más tarde. Es
 * independiente de `RECOVERY_READ_ONLY`.
 *
 * Webhooks de correo entrante y de entrega, WhatsApp, Telegram y cámaras: pueden
 * tocar datos de negocio, disparar automatizaciones o generar acciones físicas,
 * así que también se cortan aquí (ver docs/DEPLOYMENT.md §309).
 */
const BLOCKED_CALLBACK_PATH =
  /^\/(v1\/)?webhooks\/(stripe|stripe-connect|gocardless|redsys|whatsapp|email-inbound|email-events|telegram|cameras)(\/|$)/i;

export const RECOVERY_WEBHOOK_RETRY_AFTER_SECONDS = 3600;

const logger = new Logger('RecoveryGuard');

/** true si la ruta es un callback de pasarela o de facturación SaaS. */
export function isRecoveryBlockedCallbackPath(path: string): boolean {
  return BLOCKED_CALLBACK_PATH.test(path);
}

/**
 * Middleware temprano. Debe montarse ANTES de los parsers de cuerpo y del
 * `raw()` de cada webhook. No lee ni registra el cuerpo, ni cabeceras.
 */
export function recoveryWebhookBlockGuard(
  req: Pick<Request, 'method' | 'path'>,
  res: Response,
  next: NextFunction,
): void {
  if (!recoveryBlocksExternal() || !isRecoveryBlockedCallbackPath(req.path)) {
    next();
    return;
  }
  // Solo método y ruta: el cuerpo, la firma y las cabeceras no se registran.
  logger.warn(`recovery_webhooks_blocked ${req.method} ${req.path}`);
  res.setHeader('Retry-After', String(RECOVERY_WEBHOOK_RETRY_AFTER_SECONDS));
  res.status(503).json({
    statusCode: 503,
    code: 'recovery_webhooks_blocked',
    message:
      'Servicio en modo recuperación: este callback de pago no se ha procesado. Reintentar más tarde.',
  });
}
