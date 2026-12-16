import { describe, expect, it } from 'vitest';

import { latestMoveOutDate, proratedMonthly } from './portal-rules';

describe('latestMoveOutDate', () => {
  it('seis meses vista, o el final de ese mes', () => {
    expect(latestMoveOutDate({ today: '2026-12-16', noticeDays: 15, endOfMonth: false })).toBe(
      '2027-06-16',
    );
    expect(latestMoveOutDate({ today: '2026-12-16', noticeDays: 15, endOfMonth: true })).toBe(
      '2027-06-30',
    );
  });

  it('no desborda en un mes corto', () => {
    expect(latestMoveOutDate({ today: '2026-08-31', noticeDays: 0, endOfMonth: false })).toBe(
      '2027-02-28',
    );
  });

  it('un preaviso más largo que el tope manda', () => {
    expect(latestMoveOutDate({ today: '2026-01-01', noticeDays: 240, endOfMonth: false })).toBe(
      '2026-08-29',
    );
  });
});

describe('proratedMonthly', () => {
  it('los días que quedan del mes', () => {
    expect(proratedMonthly(31, '2026-12-16', '2026-12-31')).toBe(16);
    expect(proratedMonthly(10, '2026-02-01', '2026-02-28')).toBe(10);
  });

  it('varios meses ya pagados', () => {
    expect(proratedMonthly(30, '2026-04-16', '2026-06-30')).toBe(75);
  });

  it('sin días no cuesta nada', () => {
    expect(proratedMonthly(30, '2026-04-16', '2026-04-15')).toBe(0);
  });
});
