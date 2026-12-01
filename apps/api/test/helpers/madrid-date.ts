/**
 * Fechas «de hoy» y «de este mes» en hora de Madrid, la zona en la que el API
 * agrupa días y meses del negocio (`todayInTimezone`, `currentMonth`,
 * `zonedMonthStart` en `src/common/format.ts`).
 *
 * Las pruebas no deben calcular «hoy» o «este mes» en UTC: entre las 00:00 de
 * Madrid y las 00:00 UTC (22:00-24:00 UTC según la época del año) el día y, a
 * final de mes, el mes ya han cambiado en Madrid pero no en UTC, y la prueba
 * compara con un periodo distinto del que usa el API.
 */

const DAY_MS = 86_400_000;

function madridParts(now: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/** Hoy en Madrid (más `offsetDays` días) como `YYYY-MM-DD`. */
export function madridToday(offsetDays = 0, now: Date = new Date()): string {
  return madridDate(offsetDays, now).toISOString().slice(0, 10);
}

/**
 * Hoy en Madrid (más `offsetDays` días) como fecha UTC a medianoche, que es
 * como se guardan las columnas `DATE`.
 */
export function madridDate(offsetDays = 0, now: Date = new Date()): Date {
  const { year, month, day } = madridParts(now);
  return new Date(Date.UTC(year, month - 1, day) + offsetDays * DAY_MS);
}

/** Año y mes (1-12) de hoy en Madrid. */
export function madridYearMonthParts(now: Date = new Date()): { year: number; month: number } {
  const { year, month } = madridParts(now);
  return { year, month };
}

/** Mes de hoy en Madrid (más `offsetMonths` meses) como `YYYY-MM`. */
export function madridYearMonth(offsetMonths = 0, now: Date = new Date()): string {
  return madridMonthStart(offsetMonths, now).toISOString().slice(0, 7);
}

/**
 * Día 1 del mes de hoy en Madrid (más `offsetMonths` meses) como fecha UTC a
 * medianoche (para columnas `DATE` o para construir fechas dentro del mes).
 */
export function madridMonthStart(offsetMonths = 0, now: Date = new Date()): Date {
  const { year, month } = madridParts(now);
  return new Date(Date.UTC(year, month - 1 + offsetMonths, 1));
}
