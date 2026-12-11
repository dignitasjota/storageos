import { describe, expect, it } from 'vitest';

import { securityDayRange } from './security-day-range';

describe('filtro por días de los eventos de seguridad', () => {
  it('el mismo día en «Desde» y «Hasta» cubre el día entero de España', () => {
    expect(securityDayRange('2026-12-10', '2026-12-10')).toEqual({
      fromDate: '2026-12-09T23:00:00.000Z',
      toDate: '2026-12-10T22:59:59.999Z',
    });
  });

  it('en verano son dos horas de diferencia', () => {
    expect(securityDayRange('2027-07-01', '')).toEqual({ fromDate: '2027-06-30T22:00:00.000Z' });
  });

  it('sin fechas no filtra', () => {
    expect(securityDayRange('', '')).toEqual({});
  });
});
