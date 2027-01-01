import { isStaging } from '../staging/staging';

import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie';

import type { Env } from '../../config/env.schema';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';

/**
 * Cookie de refresh del TENANT (auth normal, no super admin) — compartida
 * literalmente igual por `AuthController`, `TwoFactorController` e
 * `InvitationsController` (los 3 flujos que pueden acabar en login: login
 * directo, challenge 2FA, aceptar invitación). Antes cada uno reimplementaba
 * `setRefreshCookie` a mano con el mismo cuerpo.
 */
export const TENANT_REFRESH_COOKIE_NAME = 'refresh_token';
/**
 * Staging comparte dominio padre con producción, que emite su cookie para todo
 * `.trasteros.pro`: el navegador manda las dos. Con otro nombre no se confunden, y sin
 * dominio la de staging no sale de su API. La web solo necesita saber que hay sesión:
 * se lo dice una marca sin ningún secreto.
 */
const STAGING_COOKIE_NAME = 'stg_refresh_token';
export const STAGING_SESSION_MARK = 'stg_session';

export function tenantRefreshCookieName(): string {
  return isStaging() ? STAGING_COOKIE_NAME : TENANT_REFRESH_COOKIE_NAME;
}
// Path raiz: necesario para que el middleware del frontend (otro origen en
// dev: localhost:3000) pueda leer la presencia de la cookie y proteger las
// rutas autenticadas.
export const TENANT_REFRESH_COOKIE_PATH = '/';

export function setTenantRefreshCookie(
  res: Response,
  config: ConfigService<Env, true>,
  token: string,
): void {
  const domain = config.get('COOKIE_DOMAIN', { infer: true });
  const options = {
    path: TENANT_REFRESH_COOKIE_PATH,
    secure: config.get('COOKIE_SECURE', { infer: true }),
    sameSite: config.get('COOKIE_SAMESITE', { infer: true }),
    // La cookie vive lo que la sesión más larga (la de la app instalada); la
    // caducidad real de cada sesión la decide el servidor (`sessions.expires_at`).
    maxAgeSeconds: Math.max(
      config.get('JWT_REFRESH_TTL_SECONDS', { infer: true }),
      config.get('JWT_REFRESH_APP_TTL_SECONDS', { infer: true }),
    ),
  };
  const staging = isStaging();
  setRefreshCookie(res, token, {
    ...options,
    name: tenantRefreshCookieName(),
    ...(staging ? {} : { domain }),
  });
  if (staging) setRefreshCookie(res, '1', { ...options, name: STAGING_SESSION_MARK, domain });
}

export function readTenantRefreshCookie(req: Request): string | undefined {
  return readRefreshCookie(req, tenantRefreshCookieName());
}

export function clearTenantRefreshCookie(res: Response, config: ConfigService<Env, true>): void {
  const path = TENANT_REFRESH_COOKIE_PATH;
  const domain = config.get('COOKIE_DOMAIN', { infer: true });
  if (isStaging()) {
    clearRefreshCookie(res, { name: tenantRefreshCookieName(), path });
    clearRefreshCookie(res, { name: STAGING_SESSION_MARK, path, domain });
    return;
  }
  clearRefreshCookie(res, { name: tenantRefreshCookieName(), path, domain });
}
