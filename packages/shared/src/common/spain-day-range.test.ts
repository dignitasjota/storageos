import { describe, expect, it } from 'vitest';

import { spainDayRange } from './spain-day-range';

describe('spainDayRange', () => {
  it('el mismo día en «Desde» y «Hasta» cubre las 24 horas de España', () => {
    expect(spainDayRange('2026-12-10', '2026-12-10')).toEqual({
      fromDate: '2026-12-09T23:00:00.000Z',
      toDate: '2026-12-10T23:00:00.000Z',
    });
  });

  it('en verano y los días del cambio de hora', () => {
    expect(spainDayRange('2026-07-01', '2026-07-01')).toEqual({
      fromDate: '2026-06-30T22:00:00.000Z',
      toDate: '2026-07-01T22:00:00.000Z',
    });
    // 29 de marzo: el día tiene 23 horas.
    expect(spainDayRange('2026-03-29', '2026-03-29')).toEqual({
      fromDate: '2026-03-28T23:00:00.000Z',
      toDate: '2026-03-29T22:00:00.000Z',
    });
  });

  it('un extremo vacío no filtra', () => {
    expect(spainDayRange('', '')).toEqual({});
    expect(spainDayRange('', '2026-12-31')).toEqual({ toDate: '2026-12-31T23:00:00.000Z' });
  });
});
