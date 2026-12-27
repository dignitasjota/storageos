import { timingSafeEqual } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { json, type NextFunction, type Request, type Response } from 'express';

import type { ThrottlerStorage } from '@nestjs/throttler';

/** Un correo entrante trae sus adjuntos dentro. */
export const INBOUND_EMAIL_BODY_LIMIT = '30mb';

/** Intentos con secreto erróneo que admite una IP por minuto antes del 429. */
export const INBOUND_EMAIL_MAX_FAILURES = 60;

const MINUTE = 60_000;

function matches(sent: unknown, expected: string): boolean {
  if (!expected || typeof sent !== 'string') return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Lector del cuerpo del correo entrante: comprueba `X-Inbound-Secret` antes de
 * leer nada. Sin el secreto se responde aquí mismo y se cierra la conexión.
 *
 * Estas peticiones no llegan al guard del límite general, así que los intentos
 * fallidos se cuentan aquí (los correctos no cuentan). El controlador vuelve a
 * comprobar el secreto.
 */
export function inboundEmailBodyParser(secret: string, storage: ThrottlerStorage) {
  const parser = json({ limit: INBOUND_EMAIL_BODY_LIMIT });
  const logger = new Logger('InboundEmail');

  async function reject(req: Request, res: Response): Promise<void> {
    const { isBlocked } = await storage.increment(
      `inbound-email:${req.ip ?? ''}`,
      MINUTE,
      INBOUND_EMAIL_MAX_FAILURES,
      MINUTE,
      'inbound-email-failures',
    );
    res.setHeader('Connection', 'close');
    if (isBlocked) {
      res.status(429).json({
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Demasiadas peticiones, prueba mas tarde.',
      });
      return;
    }
    logger.warn('Correo entrante rechazado: secreto ausente o incorrecto');
    res.status(403).json({
      statusCode: 403,
      error: 'Forbidden',
      message: 'Forbidden',
      code: 'invalid_inbound_secret',
    });
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    // Solo hay ruta POST; lo demás lo resuelve Nest con su límite de 100 KB.
    if (req.method !== 'POST') return next();
    if (matches(req.headers['x-inbound-secret'], secret)) return parser(req, res, next);
    reject(req, res).catch(next);
  };
}
