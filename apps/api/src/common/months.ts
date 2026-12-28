const DAY = 86_400_000;

/** Último día del mes (28-31). `month` admite valores fuera de 0-11. */
function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * Suma meses en UTC y conserva la hora. Si el día no existe en el mes de
 * destino, el último de ese mes (31 ene + 1 mes → 28 o 29 feb, nunca marzo).
 *
 * Es la única suma de meses del API. En una serie, calcular siempre desde la
 * fecha inicial (`addMonthsUtc(first, i * step)`) y no encadenar (31 → 28 →
 * 28), o indicar en `anchorDay` el día original (31 → 28 → 31).
 */
export function addMonthsUtc(date: Date, months: number, anchorDay = date.getUTCDate()): Date {
  const out = new Date(date);
  // Al día 1 antes de cambiar de mes: así no desborda.
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  out.setUTCDate(Math.min(anchorDay, lastDayOfMonth(out.getUTCFullYear(), out.getUTCMonth())));
  return out;
}

/**
 * Día del mes en el que se renueva un periodo que empieza en `periodStart`: el
 * del contrato si encaja (empezó el 31 y este periodo empieza el 28 de
 * febrero → 31), o el del propio periodo si no viene de esa fecha.
 */
export function renewalDay(periodStart: Date, contractFrom: Date | null | undefined): number {
  const own = periodStart.getUTCDate();
  if (!contractFrom) return own;
  const day = contractFrom.getUTCDate();
  const last = lastDayOfMonth(periodStart.getUTCFullYear(), periodStart.getUTCMonth());
  return Math.min(day, last) === own ? day : own;
}

/**
 * Último día de un periodo de N meses: la víspera del siguiente. Lo usan la
 * primera factura, la recurrente del prepago, la próxima factura que se enseña
 * y el abono de una baja, para que los periodos encajen sin huecos ni solapes.
 */
export function monthsPeriodEnd(
  periodStart: Date,
  months: number,
  contractFrom?: Date | null,
): Date {
  const next = addMonthsUtc(periodStart, months, renewalDay(periodStart, contractFrom));
  return new Date(next.getTime() - DAY);
}
