import { prepaidPeriodMonths, unusedPrepaidMonths } from '../../modules/contracts/prepay-credit';
import { addMonthsUtc, monthsPeriodEnd } from '../months';
import { nextContractCharge } from '../next-charge';

const d = (iso: string) => new Date(`${iso}T00:00:00Z`);
const ymd = (x: Date) => x.toISOString().slice(0, 10);
const nextDay = (x: Date) => new Date(x.getTime() + 86_400_000);

describe('addMonthsUtc', () => {
  it.each([
    ['2026-01-31', 1, '2026-02-28'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2026-01-29', 1, '2026-02-28'],
    ['2028-01-29', 1, '2028-02-29'],
    ['2026-08-30', 6, '2027-02-28'],
    ['2026-08-31', 6, '2027-02-28'],
    ['2026-11-30', 3, '2027-02-28'],
    ['2026-12-31', 1, '2027-01-31'],
    ['2026-03-15', 3, '2026-06-15'],
    ['2026-01-31', 12, '2027-01-31'],
    ['2026-03-31', -1, '2026-02-28'],
  ])('%s + %i meses = %s', (from, months, to) => {
    expect(ymd(addMonthsUtc(d(from), months))).toBe(to);
  });

  it('conserva la hora y no toca la fecha de entrada', () => {
    const from = new Date('2026-01-31T22:15:30.500Z');
    expect(addMonthsUtc(from, 1).toISOString()).toBe('2026-02-28T22:15:30.500Z');
    expect(from.toISOString()).toBe('2026-01-31T22:15:30.500Z');
  });
});

describe('periodos por meses (prepago)', () => {
  it('el día 31 vuelve a su día después de febrero', () => {
    expect(ymd(monthsPeriodEnd(d('2026-08-31'), 6))).toBe('2027-02-27');
    expect(ymd(monthsPeriodEnd(d('2027-02-28'), 6, d('2026-08-31')))).toBe('2027-08-30');
    // Un periodo que no viene de esa fecha se renueva en su propio día.
    expect(ymd(monthsPeriodEnd(d('2027-02-20'), 6, d('2026-08-31')))).toBe('2027-08-19');
  });

  it('cuatro años seguidos sin huecos, solapes ni días de más, y lo enseñado es lo mismo', () => {
    for (const months of [6, 12]) {
      for (let day = 0; day < 1461; day += 1) {
        const from = new Date(d('2026-01-01').getTime() + day * 86_400_000);
        let start = from;
        let covered: Date | null = null;
        for (let k = 1; k <= 8; k += 1) {
          const end = monthsPeriodEnd(start, months, from);
          const shown = nextContractCharge(
            {
              billingIntervalMonths: months,
              startDate: from,
              billingStartsOn: null,
              freeMonthsRemaining: 0,
              prepayDiscountPct: 0,
              coveredUntil: covered,
            },
            { rent: 50, insurance: 0 },
            from,
          )!;
          expect([shown.periodStart, shown.periodEnd]).toEqual([start, end]);
          // El siguiente empieza donde tocaría contando desde el alta.
          expect(nextDay(end)).toEqual(addMonthsUtc(from, k * months));
          // Y al irse antes se reconoce como un periodo de esos meses.
          expect(prepaidPeriodMonths(start, end, from)).toBe(months);
          expect(unusedPrepaidMonths(start, months, start, from)).toBe(months - 1);
          expect(unusedPrepaidMonths(start, months, end, from)).toBe(0);
          covered = end;
          start = nextDay(end);
        }
      }
    }
  });
});
