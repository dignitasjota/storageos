import { ForbiddenException, Logger } from '@nestjs/common';

import type { Env } from '../../config/env.schema';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

/**
 * Desde qué direcciones web se puede usar el panel (equipo y super admin).
 *
 * El panel solo se sirve en la plataforma: en un dominio propio o en el
 * subdominio de un negocio, el web redirige sus rutas a la plataforma
 * (`resolveCustomDomainRoute`). Esas webs de negocio solo necesitan las rutas
 * públicas y las del área de clientes.
 */
export interface OriginPolicy {
  /** Orígenes del panel: `ALLOWED_ORIGINS` y la dirección de `WEB_BASE_URL`. */
  panelOrigins: string[];
  /** `false`: comportamiento anterior (sin comprobar el origen ni separar CORS). */
  protect: boolean;
  /** Por qué no se protege. */
  disabledReason: 'switched_off' | 'misconfigured' | null;
}

const logger = new Logger('OriginPolicy');

/** Origen normalizado (`https://host[:puerto]`), o null si no es una URL web. */
export function toOrigin(value: string): string | null {
  try {
    const { origin } = new URL(value);
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

function isLocalOrigin(origin: string): boolean {
  const { hostname } = new URL(origin);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function resolveOriginPolicy(config: ConfigService<Env, true>): OriginPolicy {
  const panelOrigins = [
    ...new Set(
      [
        ...config.get('ALLOWED_ORIGINS', { infer: true }),
        config.get('WEB_BASE_URL', { infer: true }),
      ]
        .map(toOrigin)
        .filter((o): o is string => o !== null),
    ),
  ];
  if (config.get('ORIGIN_PROTECTION', { infer: true }).trim().toLowerCase() === 'off') {
    return { panelOrigins, protect: false, disabledReason: 'switched_off' };
  }
  // En producción con las variables sin poner (todo `localhost`), exigir el
  // origen dejaría fuera a todo el equipo: no se exige y se avisa.
  if (
    config.get('NODE_ENV', { infer: true }) === 'production' &&
    panelOrigins.every(isLocalOrigin)
  ) {
    return { panelOrigins, protect: false, disabledReason: 'misconfigured' };
  }
  return { panelOrigins, protect: true, disabledReason: null };
}

/** Aviso de arranque: qué direcciones se admiten, o por qué no se comprueban. */
export function logOriginPolicy(policy: OriginPolicy): void {
  const list = policy.panelOrigins.join(', ') || '(ninguna)';
  if (policy.disabledReason === 'misconfigured') {
    logger.error(
      `Protección por origen DESACTIVADA: en producción ALLOWED_ORIGINS y WEB_BASE_URL ` +
        `solo tienen direcciones locales (${list}). Pon la dirección pública del panel.`,
    );
  } else if (policy.disabledReason === 'switched_off') {
    logger.warn('Protección por origen desactivada con ORIGIN_PROTECTION=off.');
  } else {
    logger.log(`El panel se admite desde: ${list}`);
  }
}

/**
 * Una petición de navegador a una ruta que lee o escribe la cookie de sesión
 * solo vale desde el panel. Sin cabecera `Origin` no es un navegador (o es una
 * lectura del mismo origen): no hay cookie ajena que aprovechar. La dirección
 * del propio API también vale (documentación interactiva).
 */
export function assertPanelOrigin(req: Request, config: ConfigService<Env, true>): void {
  const origin = req.header('origin');
  if (!origin) return;
  const { panelOrigins } = resolveOriginPolicy(config);
  const apiOrigin = toOrigin(config.get('API_BASE_URL', { infer: true }));
  const normalized = toOrigin(origin);
  if (normalized && (panelOrigins.includes(normalized) || normalized === apiOrigin)) return;
  logger.warn(
    `Petición rechazada por origen: "${origin.slice(0, 200)}" en ${req.method} ${req.path}. ` +
      `Admitidos: ${panelOrigins.join(', ')}. Si es la dirección del panel, añádela a ` +
      `ALLOWED_ORIGINS (vuelta atrás: ORIGIN_PROTECTION=off).`,
  );
  throw new ForbiddenException({
    code: 'origin_not_allowed',
    message: 'Esta dirección web no está autorizada para iniciar sesión',
  });
}
