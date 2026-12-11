import { ApiError, type ApiErrorBody } from '../auth/api';
import { env } from '../env';

/**
 * Prefija `/v1` igual que en el cliente tenant (`auth/api.ts`). Mantener
 * la logica duplicada (en vez de importar) para no acoplar este modulo
 * a detalles internos del otro y poder cambiar reglas si admin diverge.
 */
function withVersion(path: string): string {
  if (path.startsWith('http')) return path;
  if (
    path.startsWith('/v1/') ||
    path === '/v1' ||
    path === '/health' ||
    path.startsWith('/webhooks/') ||
    path.startsWith('/public/widget/')
  ) {
    return path;
  }
  return `/v1${path.startsWith('/') ? '' : '/'}${path}`;
}

import { useAdminAuthStore } from './auth-store';

import type { SuperAdminRefreshResponse } from '@storageos/shared';

interface AdminFetchOptions extends Omit<RequestInit, 'body'> {
  /** Si `true` (default), añade `Authorization: Bearer` del super admin token. */
  requiresAuth?: boolean;
  /** Cualquier objeto serializable a JSON; si se pasa, fija `Content-Type`. */
  json?: unknown;
  /** Formulario con ficheros (el navegador pone el `Content-Type`). */
  formData?: FormData;
}

let refreshInFlight: Promise<string | null> | null = null;

/**
 * Lanza la rotacion del refresh token via cookie httpOnly; deduplica si ya
 * hay una en curso. Devuelve el nuevo accessToken o null si el refresh falla.
 */
async function performAdminRefresh(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${env.apiUrl}${withVersion('/admin/auth/refresh')}`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        // Solo un «no» del servidor cierra la sesión: con el límite de
        // peticiones (429) o el API caído, la cookie sigue valiendo.
        if (res.status === 401 || res.status === 403) useAdminAuthStore.getState().clear();
        return null;
      }
      const data = (await res.json()) as SuperAdminRefreshResponse;
      useAdminAuthStore.getState().setAccessToken(data.accessToken);
      return data.accessToken;
    } catch {
      // Sin red: se conserva la sesión y la siguiente petición reintenta.
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function parseJsonOrThrow(res: Response): Promise<unknown> {
  if (res.status === 204) return undefined;
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError({
      statusCode: res.status,
      error: 'Bad Response',
      message: 'Respuesta no es JSON valido',
    });
  }
}

async function executeFetch(
  input: string,
  init: RequestInit,
  options: AdminFetchOptions,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (options.json !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.requiresAuth !== false) {
    const token = useAdminAuthStore.getState().superAdminToken;
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }
  return fetch(input, {
    ...init,
    headers,
    // La cookie de refresh super_admin_refresh debe viajar con cada request.
    credentials: 'include',
  });
}

/**
 * Cliente HTTP para el panel super admin.
 *
 * Comportamiento clave:
 *   - Access token en memoria (Zustand) — NO se persiste.
 *   - Refresh via cookie httpOnly (`super_admin_refresh`) automatica gracias
 *     a `credentials: 'include'`.
 *   - Ante 401, intenta UN refresh transparente; si funciona, reintenta la
 *     request original. Si falla, limpia store y devuelve el 401.
 *   - Refreshes concurrentes se deduplican a una unica promise compartida.
 *
 * Compartimos `ApiError` con el cliente tenant para que los componentes
 * puedan reutilizar el mismo manejo de errores.
 */
export async function adminApiFetch<T = unknown>(
  path: string,
  options: AdminFetchOptions = {},
): Promise<T> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
    ...(options.formData !== undefined ? { body: options.formData } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let res = await executeFetch(url, init, options);

  if (res.status === 401 && options.requiresAuth !== false) {
    const refreshed = await performAdminRefresh();
    if (refreshed) {
      res = await executeFetch(url, init, options);
    }
  }

  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    // Pasado el plazo de la 2FA obligatoria, solo se puede activarla.
    if (
      body.code === 'admin_two_factor_required' &&
      typeof window !== 'undefined' &&
      window.location.pathname !== '/admin/security'
    ) {
      window.location.assign('/admin/security');
    }
    throw new ApiError({
      statusCode: body.statusCode ?? res.status,
      error: body.error ?? res.statusText,
      message: body.message ?? 'Error de la API',
      ...(body.details ? { details: body.details } : {}),
      // El código semántico (`no_payment_method`, `unit_code_taken`…): sin él
      // ninguna comprobación `err.body.code === …` de la web funcionaba.
      ...(body.code ? { code: body.code } : {}),
    });
  }

  return (await parseJsonOrThrow(res)) as T;
}

/**
 * Igual que `adminApiFetch` (auth + refresh transparente) pero devuelve el
 * cuerpo como `Blob` — para descargas autenticadas (p. ej. el CSV contable),
 * cuyo endpoint exige `Authorization: Bearer` y no se puede abrir con `<a>`.
 */
/**
 * Igual que `adminApiFetch` (auth + refresh transparente + errores uniformes)
 * pero devuelve la `Response` sin leer el cuerpo: para el chat en streaming
 * (Server-Sent Events) del asistente de SEO.
 */
export async function adminApiFetchResponse(
  path: string,
  options: AdminFetchOptions = {},
): Promise<Response> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let res = await executeFetch(url, init, options);
  if (res.status === 401 && options.requiresAuth !== false) {
    const refreshed = await performAdminRefresh();
    if (refreshed) res = await executeFetch(url, init, options);
  }
  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    throw new ApiError({
      statusCode: body.statusCode ?? res.status,
      error: body.error ?? res.statusText,
      message: body.message ?? 'Error de la API',
      ...(body.details ? { details: body.details } : {}),
      ...(body.code ? { code: body.code } : {}),
    });
  }
  return res;
}

/** Canal en vivo de los tickets (la respuesta sin leer, para ir leyendo los avisos). */
export function adminRealtimeResponse(signal: AbortSignal): Promise<Response> {
  const token = useAdminAuthStore.getState().superAdminToken;
  return fetch(`${env.apiUrl}${withVersion('/admin/support/tickets/stream')}`, {
    signal,
    credentials: 'include',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export async function adminApiFetchBlob(
  path: string,
  options: AdminFetchOptions = {},
): Promise<Blob> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let res = await executeFetch(url, init, options);

  if (res.status === 401 && options.requiresAuth !== false) {
    const refreshed = await performAdminRefresh();
    if (refreshed) {
      res = await executeFetch(url, init, options);
    }
  }

  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    // Pasado el plazo de la 2FA obligatoria, solo se puede activarla.
    if (
      body.code === 'admin_two_factor_required' &&
      typeof window !== 'undefined' &&
      window.location.pathname !== '/admin/security'
    ) {
      window.location.assign('/admin/security');
    }
    throw new ApiError({
      statusCode: body.statusCode ?? res.status,
      error: body.error ?? res.statusText,
      message: body.message ?? 'Error de la API',
      ...(body.details ? { details: body.details } : {}),
      // El código semántico (`no_payment_method`, `unit_code_taken`…): sin él
      // ninguna comprobación `err.body.code === …` de la web funcionaba.
      ...(body.code ? { code: body.code } : {}),
    });
  }

  return res.blob();
}

/** Filas que se bajan como mucho al exportar un listado paginado. */
export const EXPORT_MAX_ROWS = 5000;

/**
 * Recorre un listado por cursor para exportarlo entero con sus filtros.
 * `truncated` avisa si se ha quedado en el tope.
 */
export async function adminFetchAllPages<T>(
  path: string,
  params: URLSearchParams,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  const qs = new URLSearchParams(params);
  qs.delete('cursor');
  qs.set('limit', '200');
  for (;;) {
    const page = await adminApiFetch<{ items: T[]; nextCursor: string | null }>(`${path}?${qs}`);
    items.push(...page.items);
    if (!page.nextCursor) return { items, truncated: false };
    if (items.length >= EXPORT_MAX_ROWS) return { items, truncated: true };
    qs.set('cursor', page.nextCursor);
  }
}
