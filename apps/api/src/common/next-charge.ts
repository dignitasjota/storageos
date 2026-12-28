import { monthsPeriodEnd } from './months';

const DAY = 86_400_000;

const startOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const endOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const daysBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / DAY) + 1;
const latest = (...dates: (Date | null | undefined)[]): Date | null =>
  dates.filter((d): d is Date => !!d).reduce<Date | null>((a, b) => (!a || b > a ? b : a), null);

export interface NextChargeContract {
  billingIntervalMonths: number;
  /** Inicio del contrato: antes no se factura nada. */
  startDate?: Date | null;
  /** Primer día que factura la app (contrato migrado, primer pago que cubre meses). */
  billingStartsOn: Date | null;
  /** Fecha de fin (baja): no se factura más allá. */
  endDate?: Date | null;
  freeMonthsRemaining: number;
  prepayDiscountPct: unknown;
  /** Seguro dado de baja: último día cubierto (los periodos siguientes, sin él). */
  insuranceEndsOn?: Date | null;
  /**
   * Fin del último periodo ya facturado. Cuenta cualquier factura del contrato
   * con periodo, también un borrador o una anulada: la facturación mensual no
   * vuelve a facturar un periodo que ya tiene factura (ver `lastBilledPeriodWhere`).
   */
  coveredUntil: Date | null;
}

export interface NextCharge {
  /** Cuándo sale la factura: hoy si ya toca facturarla; si no, el día 1 del mes del periodo. */
  date: Date;
  amount: number;
  periodStart: Date;
  periodEnd: Date;
  /** Gasta uno de los meses gratis del contrato. */
  freeMonth: boolean;
}

/**
 * Facturas que cuentan como «ya facturado» para el próximo cargo: las de
 * cuota con periodo, en cualquier estado (como la comprobación de solapamiento
 * de la facturación recurrente).
 */
export const lastBilledPeriodWhere = {
  deletedAt: null,
  kind: 'invoice',
  periodEnd: { not: null },
} as const;

/**
 * Próximo cargo de un contrato, con la misma regla que la facturación
 * recurrente (`BillingJobsService.processGenerateRecurring`), que cada noche
 * factura el mes en curso:
 *
 * - Mensual: el primer mes, desde el actual, que aún no tiene factura y en el
 *   que ya factura el contrato (por su inicio, `billingStartsOn` y lo ya
 *   facturado). El periodo empieza el día 1 o el día en que empieza a facturar
 *   (y entonces se cobra la parte de ese mes). Si es el mes en curso, la
 *   factura sale esta noche (`date` = hoy); si no, el día 1 de ese mes.
 * - Prepago: desde el día siguiente al fin del último periodo (o desde que
 *   empieza a facturar, si no hay ninguno), los N meses con el descuento de
 *   prepago. Se factura en cuanto llega el mes en que empieza.
 *
 * Con meses gratis (solo en mensual) el alquiler de un mes completo sale a 0 y la
 * protección se sigue cobrando; los días sueltos se cobran y no gastan ninguno. Con la baja fijada, lo que queda se prorratea; si ya no queda
 * nada por facturar, devuelve `null`.
 */
export function nextContractCharge(
  c: NextChargeContract,
  amounts: { rent: number; insurance: number },
  today: Date,
): NextCharge | null {
  const thisMonth = startOfMonth(today);
  const insuranceFor = (periodStart: Date) =>
    c.insuranceEndsOn && c.insuranceEndsOn < periodStart ? 0 : amounts.insurance;
  const issueDate = (periodStart: Date) => {
    const month = startOfMonth(periodStart);
    return month <= thisMonth ? today : month;
  };

  if (c.billingIntervalMonths > 1) {
    const n = c.billingIntervalMonths;
    const periodStart = c.coveredUntil
      ? new Date(c.coveredUntil.getTime() + DAY)
      : (c.billingStartsOn ?? c.startDate ?? today);
    if (c.endDate && c.endDate < periodStart) return null;
    const fullEnd = monthsPeriodEnd(periodStart, n, c.billingStartsOn ?? c.startDate);
    const periodEnd = c.endDate && c.endDate < fullEnd ? c.endDate : fullEnd;
    const factor = Math.min(
      1,
      daysBetween(periodStart, periodEnd) / daysBetween(periodStart, fullEnd),
    );
    const pct = Number(c.prepayDiscountPct ?? 0) / 100;
    return {
      date: issueDate(periodStart),
      amount: (amounts.rent * (1 - pct) + insuranceFor(periodStart)) * n * factor,
      periodStart,
      periodEnd,
      freeMonth: false,
    };
  }

  const billingFrom = latest(c.startDate, c.billingStartsOn);
  let month = thisMonth;
  // Como mucho diez años por delante (un contrato con muchos meses ya pagados).
  for (let i = 0; i < 120; i += 1) {
    const monthEnd = endOfMonth(month);
    const periodStart = billingFrom && billingFrom > month ? billingFrom : month;
    const covered = !!c.coveredUntil && c.coveredUntil >= periodStart;
    if (periodStart <= monthEnd && !covered) {
      if (c.endDate && c.endDate < periodStart) return null;
      const periodEnd = c.endDate && c.endDate < monthEnd ? c.endDate : monthEnd;
      const share = daysBetween(periodStart, periodEnd) / daysBetween(month, monthEnd);
      const freeMonth = share >= 1 && c.freeMonthsRemaining > 0;
      const rent = freeMonth ? 0 : amounts.rent;
      return {
        date: issueDate(periodStart),
        amount: (rent + insuranceFor(periodStart)) * share,
        periodStart,
        periodEnd,
        freeMonth,
      };
    }
    if (c.endDate && c.endDate <= monthEnd) return null;
    month = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1));
  }
  return null;
}
