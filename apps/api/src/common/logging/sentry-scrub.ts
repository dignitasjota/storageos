import { REDACTED, sanitizeHeaders, sanitizeUrl } from './sanitize';

/**
 * Saneado de los eventos que van a Sentry (API y worker).
 *
 * El SDK adjunta el cuerpo de la petición a los errores (por defecto, hasta
 * 10 KB): un 500 al firmar un mandato o al guardar el TPV llevaba el IBAN, la
 * firma, la clave de Redsys o una contraseña. Aquí se quita el cuerpo y las
 * cookies, se sanean la dirección y las cabeceras (como en los logs) y se tapa
 * cualquier dato con un nombre de secreto que llegue en `extra`, `contexts` o
 * las migas. Funciones puras, sin dependencias.
 */

/** Nombres de campo cuyo valor nunca debe salir (comparación sin mayúsculas). */
const SECRET_KEY =
  /pass(word)?|secret|token|signature|firma|iban|^bic$|api_?key|authorization|cookie|cvv|card|^pin$|merchantparameters|ds_merchant|privatekey|credential/i;

const MAX_DEPTH = 6;

/** Copia de un valor con los campos de nombre sensible tapados. */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : redactSecrets(v, depth + 1);
  }
  return out;
}

interface ScrubbableRequest {
  url?: string;
  query_string?: unknown;
  headers?: Record<string, string>;
  cookies?: unknown;
  data?: unknown;
}

interface ScrubbableEvent {
  request?: ScrubbableRequest;
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  breadcrumbs?: { data?: Record<string, unknown> }[];
}

/** Sanea un evento de Sentry en el sitio y lo devuelve. */
export function scrubSentryEvent<T extends ScrubbableEvent>(event: T): T {
  const req = event.request;
  if (req) {
    // El cuerpo nunca viaja: es donde van el IBAN, la firma y las claves.
    delete req.data;
    delete req.cookies;
    if (req.url) req.url = sanitizeUrl(req.url) ?? REDACTED;
    if (req.query_string) req.query_string = REDACTED;
    if (req.headers) req.headers = sanitizeHeaders(req.headers) as Record<string, string>;
  }
  if (event.extra) event.extra = redactSecrets(event.extra) as Record<string, unknown>;
  if (event.contexts) event.contexts = redactSecrets(event.contexts) as Record<string, unknown>;
  if (event.breadcrumbs) {
    for (const b of event.breadcrumbs) scrubBreadcrumbData(b);
  }
  return event;
}

/** Migas: dirección saneada, sin query y sin campos de nombre sensible. */
export function scrubBreadcrumbData<T extends { data?: Record<string, unknown> }>(
  breadcrumb: T,
): T {
  const data = breadcrumb.data;
  if (data) {
    const clean = redactSecrets(data) as Record<string, unknown>;
    if (typeof clean.url === 'string') clean.url = sanitizeUrl(clean.url) ?? REDACTED;
    if ('http.query' in clean) clean['http.query'] = REDACTED;
    breadcrumb.data = clean;
  }
  return breadcrumb;
}
