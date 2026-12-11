/**
 * Lo que el soporte no ve en ninguna respuesta del panel de un negocio: la
 * tarjeta, las cifras del PIN o del código QR, lo tecleado en el lector, las
 * claves y los enlaces que firman o dan acceso (también los que están escritos
 * dentro de un mensaje).
 */
const MASKED_KEYS = new Set(['rfidUid', 'secretPreview', 'attemptedValue']);
const REMOVED_KEYS = new Set(['revealedSecret', 'signingUrl', 'icsUrl', 'webhookVerifyToken']);
export const SECRET_MASK = '••••';

const SECRET_PATH =
  /\/(sign\/annex|sign|sepa-mandate|invite|reset-password|waitlist-confirm)\/(?!annex\/)[A-Za-z0-9._~%-]{16,}/g;
const SECRET_QUERY = /(\/portal\/[a-z/-]*\?(?:[^\s"'<>]*&)?token=|[?&]hold=)[^&#\s"'<>]+/g;

function redactText(text: string): string {
  if (!text.includes('/') && !text.includes('hold=')) return text;
  return text.replace(SECRET_PATH, '/$1/enlace').replace(SECRET_QUERY, '$1enlace');
}

export function redactForSupport(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactForSupport);
  if (!value || typeof value !== 'object') return value;
  // Fechas, ficheros y demás objetos con clase se dejan tal cual.
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => {
      if (typeof v === 'string' && v !== '') {
        if (MASKED_KEYS.has(key)) return [key, SECRET_MASK];
        if (REMOVED_KEYS.has(key)) return [key, null];
      }
      return [key, redactForSupport(v)];
    }),
  );
}
