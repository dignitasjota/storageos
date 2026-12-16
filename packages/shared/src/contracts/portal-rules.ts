/**
 * Reglas de lo que el inquilino hace él mismo desde su área de clientes: hasta
 * cuándo puede pedir una baja y qué parte de un mes paga por el seguro.
 */

/** Como mucho se pide una baja con estos meses de antelación. */
export const MOVE_OUT_MAX_MONTHS_AHEAD = 6;

const DAY = 86_400_000;

const parse = (ymd: string) => new Date(`${ymd.slice(0, 10)}T00:00:00Z`);
const format = (d: Date) => d.toISOString().slice(0, 10);
const monthEnd = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));

/**
 * Última fecha de baja que puede pedir hoy (`YYYY-MM-DD`): seis meses vista (a
 * final de ese mes si su baja es a final de mes) y nunca antes de la primera
 * fecha que permite el preaviso.
 */
export function latestMoveOutDate(args: {
  today: string;
  noticeDays: number;
  endOfMonth: boolean;
}): string {
  const t = parse(args.today);
  const lastDayOfTarget = monthEnd(
    new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + MOVE_OUT_MAX_MONTHS_AHEAD, 1)),
  );
  const capped = args.endOfMonth
    ? lastDayOfTarget
    : new Date(
        Date.UTC(
          lastDayOfTarget.getUTCFullYear(),
          lastDayOfTarget.getUTCMonth(),
          Math.min(t.getUTCDate(), lastDayOfTarget.getUTCDate()),
        ),
      );
  const noticed = new Date(t.getTime() + args.noticeDays * DAY);
  const earliest = args.endOfMonth ? monthEnd(noticed) : noticed;
  return format(capped > earliest ? capped : earliest);
}

/**
 * Lo que cuesta una cuota mensual entre dos días (incluidos), mes a mes y en
 * proporción a los días de cada mes. En euros, redondeado al céntimo.
 */
export function proratedMonthly(monthly: number, from: string, to: string): number {
  let day = parse(from);
  const end = parse(to);
  let total = 0;
  while (day <= end) {
    const last = monthEnd(day);
    const until = last < end ? last : end;
    const days = Math.round((until.getTime() - day.getTime()) / DAY) + 1;
    total += (monthly * days) / last.getUTCDate();
    day = new Date(last.getTime() + DAY);
  }
  return Math.round(total * 100) / 100;
}
