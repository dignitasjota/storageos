import { zonedDayStart } from '../../../common/format';

/** Calendario del cobro automático con la tarjeta guardada (funciones puras). */

/** Intentos del cobro automático por periodo, y días entre uno y otro. */
export const AUTO_CHARGE_MAX_ATTEMPTS = 3;
export const AUTO_CHARGE_RETRY_DAYS = 2;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Hora de España de la tarea diaria `platform-redsys.auto-charge`. */
export const AUTO_CHARGE_CRON_HOUR = 6;
export const AUTO_CHARGE_TIMEZONE = 'Europe/Madrid';

const madridDay = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: AUTO_CHARGE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
const madridHour = (d: Date) =>
  Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: AUTO_CHARGE_TIMEZONE,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(d),
  );

/** Las `hour` en punto del día `YYYY-MM-DD` en hora de España. */
function madridAt(day: string, hour: number): Date {
  let t = zonedDayStart(day, AUTO_CHARGE_TIMEZONE).getTime() + hour * HOUR_MS;
  // El día del cambio de hora la medianoche y las 06:00 tienen otro desfase.
  t += (hour - madridHour(new Date(t))) * HOUR_MS;
  return new Date(t);
}

/**
 * Desde cuándo puede ir el siguiente intento tras uno rechazado: dos días con
 * una hora de margen (el intento se crea unos segundos después de arrancar la
 * tarea; sin margen, el reintento caía al día siguiente, cada tres días).
 */
export function autoChargeRetryFrom(lastAttemptAt: Date): Date {
  return new Date(lastAttemptAt.getTime() + AUTO_CHARGE_RETRY_DAYS * DAY_MS - HOUR_MS);
}

/**
 * Cuándo pasa la tarea diaria del cobro automático a partir de `after` (las
 * `AUTO_CHARGE_CRON_HOUR` en punto, en hora de España, igual que el
 * `@Cron` con `timeZone: 'Europe/Madrid'`). Lo usa el calendario para pintar
 * cada cobro y reintento el día en que de verdad se hace.
 */
export function nextAutoChargeRun(after: Date): Date {
  const today = madridAt(madridDay(after), AUTO_CHARGE_CRON_HOUR);
  if (today.getTime() >= after.getTime()) return today;
  const tomorrow = new Date(
    zonedDayStart(madridDay(after), AUTO_CHARGE_TIMEZONE).getTime() + 30 * HOUR_MS,
  );
  return madridAt(madridDay(tomorrow), AUTO_CHARGE_CRON_HOUR);
}
