/**
 * Limpieza de lo que se guarda en los registros de acciones.
 *
 * `changes` es `jsonb` y Postgres rechaza el carácter nulo y las mitades sueltas
 * de un par UTF-16: con un motivo que los llevara, la acción se ejecutaba y la
 * entrada del registro se perdía sin que nadie se enterase.
 */

// Caracteres de control, salvo tabulador, salto de línea y retorno.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const MAX_TEXT = 10_000;
const MAX_ITEMS = 1_000;
const MAX_DEPTH = 12;

export function sanitizeAuditText(value: string): string {
  const cut = value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  // El recorte puede partir un par UTF-16: las mitades sueltas se quitan después.
  return cut.replace(CONTROL_CHARS, '').replace(LONE_SURROGATE, '�');
}

/** Devuelve una copia que Postgres acepta siempre como `jsonb`. */
export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeAuditText(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return null;
  if (depth >= MAX_DEPTH) return '…';
  // Fechas, importes (`Decimal`)…: lo que diría su JSON.
  const toJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson === 'function') {
    return sanitizeAuditValue((toJson as () => unknown).call(value), depth + 1);
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ITEMS).map((v) => sanitizeAuditValue(v, depth + 1) ?? null);
  }
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    out[sanitizeAuditText(key)] = sanitizeAuditValue(v, depth + 1);
  }
  return out;
}

/** Lo que se guarda cuando el detalle no hay forma de guardarlo. */
export const AUDIT_DETAIL_LOST = { error: 'no se pudo guardar el detalle' } as const;
