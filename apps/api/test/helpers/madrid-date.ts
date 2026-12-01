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

/**
 * El instante en que en Madrid son las `hour:minute` del día de hoy (más
 * `offsetDays` días). Sirve para llamar a los crons que miran la hora local
 * del negocio («a las 8 de Madrid») sin depender de la hora a la que corre la
 * prueba: buscar la hora sobre el día UTC da el día anterior entre las 00:00
 * de Madrid y las 00:00 UTC. Tiene en cuenta el cambio de hora; una hora que
 * ese día no existe (las 2:30 del último domingo de marzo) lanza un error.
 */
export function madridAt(hour: number, minute = 0, offsetDays = 0, now: Date = new Date()): Date {
  const day = madridDate(offsetDays, now);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const want = `${day.toISOString().slice(0, 10)}, ${String(hour).padStart(2, '0')}:${String(
    minute,
  ).padStart(2, '0')}`;
  // Madrid va 1 h (invierno) o 2 h (verano) por delante de UTC.
  for (const offsetHours of [1, 2]) {
    const candidate = new Date(day.getTime() + ((hour - offsetHours) * 60 + minute) * 60_000);
    if (fmt.format(candidate) === want) return candidate;
  }
  throw new Error(`En Madrid no existen las ${want}`);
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
