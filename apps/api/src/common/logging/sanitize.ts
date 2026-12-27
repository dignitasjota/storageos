/**
 * Saneado de datos de request antes de que lleguen a los logs (pino → Loki)
 * o a Sentry. Hay secretos que NO viajan en `Authorization`/cookies:
 *
 *  - cabeceras propias: `x-device-key` (cerraduras), `x-camera-token`
 *    (ingesta de cámaras), `x-inbound-secret` (email entrante),
 *    `x-telegram-bot-api-secret-token` (webhook de Telegram),
 *    `x-internal-token` (llamadas del servidor del web);
 *  - query string: `GET /access/verify?key=<DEVICE_KEY>&pin=<PIN>` (terminales
 *    que integran por "URL con placeholders") y `hub.verify_token` de Meta;
 *  - tokens en la RUTA: enlaces del API (`/public/...`) y páginas del web
 *    (firma, mandato, descargas, vistas previas, invitaciones…).
 *
 * Todo el que pueda leer los logs (Grafana/Loki, Sentry) podría abrir puertas,
 * firmar contratos ajenos o aceptar invitaciones. Funciones puras.
 */
import { SECRET_PATH_SOURCE } from '@storageos/shared';

export const REDACTED = '[REDACTED]';

/** Cabeceras con secretos (en minúsculas, como las expone Node). */
export const SENSITIVE_HEADERS = [
  'authorization',
  'cookie',
  'x-device-key',
  'x-camera-token',
  'x-inbound-secret',
  'x-internal-token',
  'x-telegram-bot-api-secret-token',
] as const;

/** Parámetros de query cuyo valor es un secreto (comparación exacta, sin mayúsculas). */
const SENSITIVE_QUERY_KEYS = new Set([
  'key',
  'pin',
  'qr',
  'card',
  'token',
  'secret',
  'code',
  'password',
  'hub.verify_token',
  // Peticiones salientes (Meta, Google): aunque ya van en cabecera, por si acaso.
  'access_token',
  'client_secret',
  'refresh_token',
  'fb_exchange_token',
  // Clave de la API clásica de SISTRIX (va en la URL: `?api_key=`).
  'api_key',
  'apikey',
  // Propuestas (`?sig=`), trastero guardado, vistas previas y vuelta de OAuth.
  'sig',
  'hold',
  'preview',
  'state',
  // Direcciones firmadas del almacén (cabecera `Location` de una descarga).
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
]);

/** Rutas cuyo segmento siguiente es un token (con o sin prefijo `/v1`). */
const TOKEN_PATH_PATTERNS: RegExp[] = [
  /(\/invitations\/token\/)[^/?#]+/g,
  // Vistas previas firmadas (`/platform-blog/preview/<token>` y similares).
  /(\/preview\/)[^/?#]+/g,
  // El token del bot de Telegram va en la ruta de cada llamada saliente.
  /(\/bot)\d+:[A-Za-z0-9_-]+/g,
  // El webhook de Slack es en sí mismo el secreto.
  /(hooks\.slack\.com\/services\/)[^?#\s]+/g,
];

/** Rutas `/public/...` que solo llevan identificadores que se ven en la web. */
const CLEAR_PUBLIC_PATH =
  /^(?:(?:landing|widget|marketing|sales|offers|verifactu)(?:\/|$)|move-in\/book\/|waitlist\/(?!interest\/))/;

/**
 * En `/public/<recurso>/<token>` (o `/public/<recurso>/sign|interest|
 * unsubscribe/<token>`) se tapa el token. Un recurso público nuevo queda
 * tapado salvo que se apunte en `CLEAR_PUBLIC_PATH`.
 */
function redactPublicPath(path: string): string {
  return path.replace(/(\/public\/)(.+)/, (match, prefix: string, rest: string) => {
    if (CLEAR_PUBLIC_PATH.test(rest)) return match;
    const clean = rest.replace(
      /^([^/]+\/(?:(?:sign|interest|unsubscribe)\/)?)[^/]+/,
      `$1${REDACTED}`,
    );
    return `${prefix}${clean}`;
  });
}

function redactPath(path: string): string {
  // Las páginas del web con token: la misma lista que usa la analítica.
  let out = path.replace(new RegExp(SECRET_PATH_SOURCE, 'g'), `/$1/${REDACTED}`);
  for (const re of TOKEN_PATH_PATTERNS) out = out.replace(re, `$1${REDACTED}`);
  return redactPublicPath(out);
}

function isSensitiveQueryKey(key: string): boolean {
  return SENSITIVE_QUERY_KEYS.has(key.toLowerCase());
}

/** Enmascara tokens de la ruta y valores sensibles de la query string. */
export function sanitizeUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  const qIndex = url.indexOf('?');
  const path = redactPath(qIndex === -1 ? url : url.slice(0, qIndex));
  const query = qIndex === -1 ? '' : url.slice(qIndex + 1);

  if (!query) return path;

  const parts = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return pair;
    let rawKey = pair.slice(0, eq);
    try {
      rawKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      // clave mal codificada: se evalúa tal cual
    }
    return isSensitiveQueryKey(rawKey) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
  });
  return `${path}?${parts.join('&')}`;
}

/** Copia del objeto `query` ya parseado con los valores sensibles enmascarados. */
export function sanitizeQuery(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    out[k] = isSensitiveQueryKey(k) ? REDACTED : v;
  }
  return out;
}

/** Cabeceras cuyo valor es una dirección: se sanea como tal. */
const URL_HEADERS = ['referer', 'location'];

/** Copia de un objeto de cabeceras con las sensibles enmascaradas. */
export function sanitizeHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    const name = k.toLowerCase();
    if ((SENSITIVE_HEADERS as readonly string[]).includes(name)) out[k] = REDACTED;
    else if (URL_HEADERS.includes(name) && typeof v === 'string') out[k] = sanitizeUrl(v);
    else out[k] = v;
  }
  return out;
}

/**
 * Serializer de `req` para pino-http: recibe el objeto ya serializado por
 * pino (`{ id, method, url, query, params, headers, remoteAddress, ... }`) y
 * devuelve una copia saneada. `params` se descarta: con el versioning URI
 * contiene la ruta troceada (`path: ['v1', 'public', 'reviews', '<token>']`)
 * y ya está en `url`.
 */
export function serializeRequestForLog(req: Record<string, unknown>): Record<string, unknown> {
  const { params: _params, ...rest } = req;
  return {
    ...rest,
    url: sanitizeUrl(req.url as string | undefined),
    query: sanitizeQuery(req.query),
    headers: sanitizeHeaders(req.headers),
  };
}

/** Serializer de `res`: la cabecera `Location` de un enlace puede llevar un token. */
export function serializeResponseForLog(res: Record<string, unknown>): Record<string, unknown> {
  return { ...res, headers: sanitizeHeaders(res.headers) };
}
