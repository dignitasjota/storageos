/**
 * Lectura de las filas del histórico de facturación de otro programa (p. ej.
 * SpaceManager). Funciones puras: las usa el importador del API y sus pruebas.
 */

export const LEGACY_INVOICE_STATUSES = ['paid', 'pending', 'cancelled'] as const;
export type LegacyInvoiceStatus = (typeof LEGACY_INVOICE_STATUSES)[number];

export const LEGACY_INVOICE_STATUS_LABELS: Record<LegacyInvoiceStatus, string> = {
  paid: 'Pagada',
  pending: 'Pendiente',
  cancelled: 'Anulada',
};

/** Sistema de origen cuando ni el fichero ni la importación lo dicen. */
export const LEGACY_DEFAULT_SOURCE_SYSTEM = 'Sistema anterior';

const plain = (v: string) => v.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const STATUS_WORDS: Record<string, LegacyInvoiceStatus> = {
  pagada: 'paid',
  pagado: 'paid',
  cobrada: 'paid',
  cobrado: 'paid',
  paid: 'paid',
  liquidada: 'paid',
  saldada: 'paid',
  pendiente: 'pending',
  impagada: 'pending',
  impagado: 'pending',
  'no pagada': 'pending',
  'sin pagar': 'pending',
  'pendiente de pago': 'pending',
  'pendiente de cobro': 'pending',
  vencida: 'pending',
  devuelta: 'pending',
  'parcialmente pagada': 'pending',
  parcial: 'pending',
  pending: 'pending',
  unpaid: 'pending',
  overdue: 'pending',
  outstanding: 'pending',
  open: 'pending',
  due: 'pending',
  'partially paid': 'pending',
  'part paid': 'pending',
  settled: 'paid',
  'fully paid': 'paid',
  voided: 'cancelled',
  credited: 'cancelled',
  anulada: 'cancelled',
  anulado: 'cancelled',
  cancelada: 'cancelled',
  cancelado: 'cancelled',
  abonada: 'cancelled',
  rectificada: 'cancelled',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  void: 'cancelled',
};

/** Estado del texto del fichero, o null si no se reconoce (o viene vacío). */
export function parseLegacyStatus(value: string | undefined): LegacyInvoiceStatus | null {
  const v = plain(value ?? '');
  if (!v) return null;
  return STATUS_WORDS[v] ?? null;
}

/**
 * Importe en texto → número con 2 decimales, o null. Admite «1.234,56»,
 * «1,234.56», «1234,5», «€ 12», «-12,00» y «(12,00)» (negativo).
 */
export function parseLegacyAmount(value: string | undefined | null): number | null {
  let v = String(value ?? '').trim();
  if (!v) return null;
  let negative = false;
  if (/^\(.*\)$/.test(v)) {
    negative = true;
    v = v.slice(1, -1);
  }
  v = v.replace(/eur|€|\s/gi, '');
  if (v.startsWith('-')) {
    negative = !negative;
    v = v.slice(1);
  } else if (v.endsWith('-')) {
    negative = !negative;
    v = v.slice(0, -1);
  }
  if (v.startsWith('+')) v = v.slice(1);
  if (!/^[\d.,]+$/.test(v)) return null;
  const lastComma = v.lastIndexOf(',');
  const lastDot = v.lastIndexOf('.');
  let normalized: string;
  if (lastComma >= 0 && lastDot >= 0) {
    // El último separador es el decimal; el otro, de miles.
    normalized = lastComma > lastDot ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  } else if (lastComma >= 0) {
    // Solo comas: de miles si van en grupos de 3 («1,234,567»); si no, decimal.
    if (/^\d{1,3}(,\d{3})+$/.test(v)) normalized = v.replace(/,/g, '');
    else if (v.split(',').length === 2) normalized = v.replace(',', '.');
    else return null;
  } else if (lastDot >= 0) {
    // Solo puntos: de miles si van en grupos de 3 («1.234»); si no, decimal
    // («12.5», o «60.4999999» de una celda numérica de Excel).
    if (/^\d{1,3}(\.\d{3})+$/.test(v)) normalized = v.replace(/\./g, '');
    else if (v.split('.').length === 2) normalized = v;
    else return null;
  } else {
    normalized = v;
  }
  const n = Number(normalized);
  if (!Number.isFinite(n)) return null;
  return Math.round((negative ? -n : n) * 100) / 100;
}

const pad = (n: number) => String(n).padStart(2, '0');

const isRealDay = (y: number, m: number, d: number) => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/**
 * Fecha en texto → `YYYY-MM-DD`, o null. Admite `2024-03-15`, `15/03/2024`,
 * `15-3-24`, `15.03.2024`, una fecha con hora y el número de serie de Excel.
 */
export function parseLegacyDate(value: string | undefined): string | null {
  const v = (value ?? '').trim();
  if (!v) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(v);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return isRealDay(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?:\s.*)?$/.exec(v);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    let y = Number(m[3]);
    if (m[3]!.length === 2) y += y >= 70 ? 1900 : 2000;
    return isRealDay(y, mo, d) ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
  // Número de serie de Excel (días desde el 30-12-1899), entre 1980 y 2100.
  if (/^\d{5}(\.\d+)?$/.test(v)) {
    const serial = Math.floor(Number(v));
    if (serial >= 29221 && serial <= 73415) {
      const date = new Date(Date.UTC(1899, 11, 30) + serial * 86_400_000);
      return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
    }
  }
  return null;
}

export interface LegacyAmountsInput {
  base: number | null;
  taxAmount: number | null;
  total: number | null;
  amountPaid: number | null;
  status: LegacyInvoiceStatus | null;
}

export interface LegacyAmounts {
  base: number;
  taxAmount: number;
  total: number;
  amountPaid: number;
  status: LegacyInvoiceStatus;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Completa los importes de una factura del histórico y comprueba que cuadran:
 * con total y base, el IVA es la diferencia; con base e IVA, el total es la
 * suma; con solo el total, sin IVA. El estado, si no viene, sale de lo cobrado.
 */
export function resolveLegacyAmounts(
  input: LegacyAmountsInput,
): { ok: true; value: LegacyAmounts } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let { base, taxAmount, total } = input;
  if (total === null) {
    if (base === null) {
      return { ok: false, errors: ['total: indica el total de la factura (o la base y el IVA)'] };
    }
    total = round2(base + (taxAmount ?? 0));
  }
  if (base === null) base = round2(total - (taxAmount ?? 0));
  if (taxAmount === null) taxAmount = round2(total - base);
  if (Math.abs(round2(base + taxAmount) - total) > 0.01) {
    errors.push(`total: la base (${base}) más el IVA (${taxAmount}) no da el total (${total})`);
  }
  let amountPaid = input.amountPaid;
  let status = input.status;
  if (status === null) {
    if (amountPaid === null) {
      errors.push('estado: indica si está pagada, pendiente o anulada (o lo cobrado)');
    } else {
      status = Math.abs(amountPaid) >= Math.abs(total) - 0.005 ? 'paid' : 'pending';
    }
  }
  if (amountPaid === null) amountPaid = status === 'paid' ? total : 0;
  if (total >= 0 && (amountPaid < 0 || amountPaid > total + 0.005)) {
    errors.push(`cobrado: lo cobrado (${amountPaid}) no puede pasar del total (${total})`);
  }
  if (errors.length || status === null) return { ok: false, errors };
  return { ok: true, value: { base, taxAmount, total, amountPaid, status } };
}

/** Lo que quedó sin pagar de una factura del histórico (0 si no está pendiente). */
export function legacyPendingAmount(inv: {
  status: LegacyInvoiceStatus;
  total: number;
  amountPaid: number;
}): number {
  if (inv.status !== 'pending') return 0;
  return Math.max(0, round2(inv.total - inv.amountPaid));
}
