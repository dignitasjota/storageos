import { describe, expect, it } from 'vitest';

import {
  coveredOn,
  daysBetweenInclusive,
  insuranceCoverage,
  insuranceMonthBounds,
  summarizeInsuranceMonth,
} from './periods';

const row = (contractId: string, from: string, to: string | null, premium = 10, taxRate = 21) => ({
  contractId,
  coverage: { from, to },
  monthlyPremium: premium,
  taxRate,
  item: `${contractId}:${from}`,
});

describe('insuranceCoverage', () => {
  it('recorta al inicio y al fin del contrato', () => {
    expect(
      insuranceCoverage(
        { startsOn: '2026-01-01', endsOn: null, startsWithContract: false },
        { startDate: '2026-01-10', endDate: '2026-03-15' },
      ),
    ).toEqual({ from: '2026-01-10', to: '2026-03-15' });
  });

  it('el periodo que empieza con el contrato sigue su fecha de inicio', () => {
    expect(
      insuranceCoverage(
        { startsOn: '2026-06-30', endsOn: null, startsWithContract: true },
        { startDate: '2026-05-01', endDate: null },
      ),
    ).toEqual({ from: '2026-05-01', to: null });
  });

  it('sin días cubiertos devuelve null', () => {
    expect(
      insuranceCoverage(
        { startsOn: '2026-04-01', endsOn: null, startsWithContract: false },
        { startDate: '2026-01-01', endDate: '2026-03-31' },
      ),
    ).toBeNull();
  });

  it('coveredOn incluye los dos extremos', () => {
    const c = { from: '2026-02-01', to: '2026-02-28' };
    expect(coveredOn(c, '2026-02-01')).toBe(true);
    expect(coveredOn(c, '2026-02-28')).toBe(true);
    expect(coveredOn(c, '2026-03-01')).toBe(false);
    expect(coveredOn({ from: '2026-02-01', to: null }, '2030-01-01')).toBe(true);
  });
});

describe('fechas', () => {
  it('meses y días', () => {
    expect(insuranceMonthBounds('2028-02')).toEqual({
      first: '2028-02-01',
      last: '2028-02-29',
      days: 29,
    });
    expect(daysBetweenInclusive('2026-03-01', '2026-03-31')).toBe(31);
    expect(daysBetweenInclusive('2026-03-05', '2026-03-04')).toBe(0);
  });
});

describe('summarizeInsuranceMonth', () => {
  it('alta, baja, cambio de plan y días del mes', () => {
    const rows = [
      // A: asegurado todo el mes.
      row('A', '2025-12-01', null),
      // B: alta el 11 de marzo.
      row('B', '2026-03-11', null),
      // C: baja el 20 de marzo.
      row('C', '2026-01-01', '2026-03-20'),
      // D: cambia de plan el 16 (de 10 € a 20 €).
      row('D', '2026-01-01', '2026-03-15', 10),
      row('D', '2026-03-16', null, 20),
      // E: no toca marzo.
      row('E', '2026-04-01', null),
    ];
    const s = summarizeInsuranceMonth(rows, '2026-03');
    expect(s.insured).toBe(4);
    expect(s.started).toBe(1);
    expect(s.ended).toBe(1);
    expect(s.changed).toBe(1);
    expect(s.insuredAtMonthEnd).toBe(3);
    expect(s.days).toBe(31 + 21 + 20 + 15 + 16);
    const b = s.lines.find((l) => l.item === 'B:2026-03-11')!;
    expect(b.movements).toEqual(['start']);
    // 10 € × 21 / 31 días.
    expect(b.accruedCents).toBe(Math.round((1000 * 21) / 31));
    expect(b.vatCents).toBe(Math.round((b.accruedCents * 21) / 100));
    const d1 = s.lines.find((l) => l.item === 'D:2026-01-01')!;
    const d2 = s.lines.find((l) => l.item === 'D:2026-03-16')!;
    expect(d1.movements).toEqual(['change_out']);
    expect(d2.movements).toEqual(['change_in']);
    expect(d2.accruedCents).toBe(Math.round((2000 * 16) / 31));
    const a = s.lines.find((l) => l.item === 'A:2025-12-01')!;
    expect(a.accruedCents).toBe(1000);
    expect(a.movements).toEqual([]);
  });

  it('alta y baja en el mismo mes; un hueco no es un cambio', () => {
    const s = summarizeInsuranceMonth(
      [row('A', '2026-03-05', '2026-03-10'), row('A', '2026-03-20', null)],
      '2026-03',
    );
    expect(s.started).toBe(2);
    expect(s.ended).toBe(1);
    expect(s.changed).toBe(0);
    expect(s.insured).toBe(1);
    expect(s.lines[0]!.movements).toEqual(['start_end']);
  });
});
