import { currentMonth, zonedDayStart } from '../../common/format';

/** Hora de España a la que corre la tarea del resumen (días 2 a 5). */
export const DIGEST_HOUR = 9;
/** Primer y último día del mes en que la tarea automática lo intenta. */
export const DIGEST_FIRST_DAY = 2;
export const DIGEST_LAST_DAY = 5;

export interface DigestMonthWindow {
  key: string;
  label: string;
  start: Date;
  end: Date;
}

/** Intervalo (hora de Madrid) de un mes AAAA-MM y su nombre («noviembre de 2026»). */
export function monthWindow(key: string): DigestMonthWindow {
  const [y, m] = key.split('-').map(Number) as [number, number];
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return {
    key,
    label,
    start: zonedDayStart(`${key}-01`),
    end: zonedDayStart(`${nextY}-${String(nextM).padStart(2, '0')}-01`),
  };
}

/** Mes anterior al de `now` en hora de Madrid: clave AAAA-MM y su intervalo. */
export function previousMonthWindow(now: Date): DigestMonthWindow {
  const [y, m] = currentMonth(now).key.split('-').map(Number) as [number, number];
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  return monthWindow(`${prevY}-${String(prevM).padStart(2, '0')}`);
}

/** Día del mes y hora de `now` en Madrid, y la clave AAAA-MM del mes. */
function madridParts(now: Date): { y: number; m: number; d: number; hour: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get('year'), m: get('month'), d: get('day'), hour: get('hour') };
}

/** Las 9:00 de España del día `d` del mes `y-m`. */
function runAt(y: number, m: number, d: number): Date {
  const day = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // El cambio de hora es el último domingo de marzo y de octubre: nunca entre
  // los días 2 y 5, así que la medianoche más 9 h son las 9:00.
  return new Date(zonedDayStart(day).getTime() + DIGEST_HOUR * 3_600_000);
}

/**
 * Situación del resumen del mes anterior a `now` y la próxima vez que la
 * tarea automática hará algo (la del día 2 del mes siguiente si este ya salió
 * o ya no se va a repetir).
 */
export function digestSchedule(
  now: Date,
  args: { done: boolean; failedThisMonth: boolean },
): { state: 'done' | 'pending' | 'retrying' | 'missed'; nextAutoRunAt: Date } {
  const { y, m, d, hour } = madridParts(now);
  const nextMonth = () => runAt(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, DIGEST_FIRST_DAY);
  if (args.done) return { state: 'done', nextAutoRunAt: nextMonth() };
  if (d < DIGEST_FIRST_DAY)
    return { state: 'pending', nextAutoRunAt: runAt(y, m, DIGEST_FIRST_DAY) };
  if (d <= DIGEST_LAST_DAY) {
    if (hour < DIGEST_HOUR) {
      return {
        state: args.failedThisMonth ? 'retrying' : 'pending',
        nextAutoRunAt: runAt(y, m, d),
      };
    }
    if (d < DIGEST_LAST_DAY) {
      return {
        state: args.failedThisMonth ? 'retrying' : 'pending',
        nextAutoRunAt: runAt(y, m, d + 1),
      };
    }
  }
  return { state: 'missed', nextAutoRunAt: nextMonth() };
}
