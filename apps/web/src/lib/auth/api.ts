import { APP_LOCKED_EVENT } from '../app-lock/idle';
import { env } from '../env';
import { isInstalledApp } from '../pwa/installed';

import { isSupportTab, leaveImpersonation } from './impersonation';
import { useAuthStore } from './store';

export interface ApiErrorBody {
  statusCode: number;
  error: string;
  message: string;
  details?: unknown;
  /** Codigo semantico que emite HttpExceptionFilter (p.ej. `no_payment_method`). */
  code?: string;
}

export class ApiError extends Error {
  readonly statusCode: number;
  readonly body: ApiErrorBody;

  constructor(body: ApiErrorBody) {
    super(body.message);
    this.name = 'ApiError';
    this.statusCode = body.statusCode;
    this.body = body;
  }
}

interface ApiFetchOptions extends Omit<RequestInit, 'body'> {
  /** Si `true` (default), añade `Authorization: Bearer` y reintenta tras refresh ante 401. */
  requiresAuth?: boolean;
  /** Cualquier objeto serializable a JSON; si se pasa, fija `Content-Type`. */
  json?: unknown;
  /**
   * Body multipart/form-data. El navegador fija automáticamente el header
   * `Content-Type` con el boundary correcto, así que NO lo seteamos a mano.
   */
  formData?: FormData;
}

/**
 * Anteponemos `/v1` a cualquier path absoluto que el caller pase, salvo
 * cuando ya viene versionado o es una ruta excepcionada (`/health`,
 * `/webhooks/...`, `/public/widget/...`). Mantenemos los URLs absolutos
 * (`http://...`) sin tocar.
 *
 * Asi el resto del frontend sigue escribiendo `/auth/login`, `/contracts`,
 * etc. sin enterarse del versioning.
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

let refreshInFlight: Promise<string | null> | null = null;

/**
 * La renovación no ha podido hacerse (sin conexión, servidor caído…): la
 * sesión puede seguir siendo válida, así que no se borra ni se manda al login.
 */
export class RefreshUnavailableError extends Error {
  constructor() {
    super('refresh_unavailable');
    this.name = 'RefreshUnavailableError';
  }
}

/**
 * Lanza la rotacion del refresh token; deduplica si ya hay una en curso.
 * Exportado para que `AuthBootstrap` comparta la MISMA promesa: dos refresh
 * simultáneos con la misma cookie se interpretan en el backend como reuso de
 * token (y, fuera del margen de gracia, revocan todas las sesiones).
 */
export async function performRefresh(): Promise<string | null> {
  // Una sesión de soporte (impersonación) no se renueva con la cookie: sería
  // la sesión de otra persona en este navegador. Al caducar, se termina.
  if (isSupportTab()) {
    useAuthStore.getState().clear();
    leaveImpersonation();
    return null;
  }
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      let res: Response;
      try {
        res = await fetch(`${env.apiUrl}${withVersion('/auth/refresh')}`, {
          method: 'POST',
          credentials: 'include',
          ...(isInstalledApp() ? { headers: { 'X-App-Mode': 'installed' } } : {}),
        });
      } catch {
        // Sin red (p. ej. al abrir la app del móvil antes de que haya cobertura).
        throw new RefreshUnavailableError();
      }
      // Servidor caído o límite de peticiones: tampoco dice que la sesión acabó.
      if (res.status >= 500 || res.status === 429) throw new RefreshUnavailableError();
      if (res.status === 403) {
        // La empresa exige la verificación en dos pasos y aún no está activada:
        // se lleva a la persona a activarla (la sesión ya no se puede renovar).
        const body = (await res.json().catch(() => null)) as {
          code?: string;
          details?: { enrolmentToken?: string };
        } | null;
        useAuthStore.getState().clear();
        const token = body?.details?.enrolmentToken;
        if (
          body?.code === 'two_factor_enrolment_required' &&
          token &&
          typeof window !== 'undefined'
        ) {
          window.location.assign(`/security/enrolment/${encodeURIComponent(token)}`);
          // La página se va: no se resuelve, para que nadie mande al login entretanto.
          await new Promise<never>(() => undefined);
        }
        return null;
      }
      if (!res.ok) {
        useAuthStore.getState().expire();
        return null;
      }
      const data = (await res.json()) as { accessToken: string };
      useAuthStore.getState().setAccessToken(data.accessToken);
      return data.accessToken;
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
  options: ApiFetchOptions,
): Promise<Response> {
  // Los headers que pasa el caller viven en `options.headers` (p. ej. el
  // `Authorization: Bearer <portalToken>` del portal del inquilino, que usa
  // `requiresAuth: false`). Hay que partir de ellos, no de `init.headers`
  // (que `apiFetch` nunca rellena), o se perderían y el portal daría 401.
  const headers = new Headers(options.headers);
  // Desde la app instalada en el móvil la sesión dura 90 días (no 7).
  if (isInstalledApp()) headers.set('X-App-Mode', 'installed');
  if (options.json !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.requiresAuth !== false) {
    const token = useAuthStore.getState().accessToken;
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }
  return fetch(input, {
    ...init,
    headers,
    credentials: 'include',
  });
}

/**
 * Cliente HTTP central. Maneja Bearer automatico, JSON-encoding, errores
 * uniformes y refresh transparente ante 401.
 */
export async function apiFetch<T = unknown>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
    ...(options.formData !== undefined ? { body: options.formData } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    // Que la petición siga aunque la página se cierre (p. ej. al cerrar sesión).
    ...(options.keepalive ? { keepalive: true } : {}),
  };

  let res = await executeFetch(url, init, options);

  if (res.status === 401 && options.requiresAuth !== false) {
    // Posible token caducado o aun no bootstrapped. Intentamos refresh.
    const refreshed = await performRefresh();
    if (refreshed) {
      res = await executeFetch(url, init, options);
    }
  }

  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    leaveIfTenantGone(body, options);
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
 * Igual que `apiFetch` (auth + refresh transparente) pero devuelve el cuerpo
 * como `Blob` — para descargas autenticadas (p. ej. el CSV del feed de
 * catálogo), cuyo endpoint exige `Authorization: Bearer` y no se puede abrir
 * con un `<a href>` normal.
 */
export async function apiFetchBlob(path: string, options: ApiFetchOptions = {}): Promise<Blob> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let res = await executeFetch(url, init, options);

  if (res.status === 401 && options.requiresAuth !== false) {
    const refreshed = await performRefresh();
    if (refreshed) {
      res = await executeFetch(url, init, options);
    }
  }

  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    leaveIfTenantGone(body, options);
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

/**
 * Igual que `apiFetch` (auth + refresh transparente + errores uniformes) pero
 * devuelve la `Response` sin consumir el cuerpo — para leer respuestas en
 * streaming (Server-Sent Events del asistente IA).
 */
export async function apiFetchResponse(
  path: string,
  options: ApiFetchOptions = {},
): Promise<Response> {
  const url = path.startsWith('http') ? path : `${env.apiUrl}${withVersion(path)}`;
  const init: RequestInit = {
    method: options.method ?? 'GET',
    ...(options.json !== undefined ? { body: JSON.stringify(options.json) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let res = await executeFetch(url, init, options);
  if (res.status === 401 && options.requiresAuth !== false) {
    const refreshed = await performRefresh();
    if (refreshed) res = await executeFetch(url, init, options);
  }

  if (!res.ok) {
    const body = (await parseJsonOrThrow(res).catch(() => ({}))) as Partial<ApiErrorBody>;
    leaveIfTenantGone(body, options);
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
  return res;
}

/**
 * La empresa se dio de baja o se borró (403 `tenant_unavailable`): la sesión
 * ya no sirve. Se cierra y se vuelve al login en vez de dejar el panel lleno
 * de errores sueltos.
 */
function leaveIfTenantGone(body: Partial<ApiErrorBody>, options: ApiFetchOptions): void {
  // La app se quedó sin uso según el servidor: la pantalla de bloqueo.
  if (body.code === 'app_locked' && typeof window !== 'undefined') {
    window.dispatchEvent(new Event(APP_LOCKED_EVENT));
  }
  if (body.code !== 'tenant_unavailable' || options.requiresAuth === false) return;
  useAuthStore.getState().clear();
  if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
    window.location.assign('/login?reason=unavailable');
  }
}
