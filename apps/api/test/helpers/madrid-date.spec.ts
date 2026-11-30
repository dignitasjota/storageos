import {
  madridDate,
  madridMonthStart,
  madridToday,
  madridYearMonth,
  madridYearMonthParts,
} from './madrid-date';

describe('madrid-date (helpers de las e2e)', () => {
  // 23:30 UTC del 30-11 = 00:30 del 1-12 en Madrid (invierno, UTC+1).
  const lateNovember = new Date('2026-11-30T23:30:00Z');
  // 22:30 UTC del 31-07 = 00:30 del 1-08 en Madrid (verano, UTC+2).
  const lateJuly = new Date('2026-07-31T22:30:00Z');
  // 23:30 UTC del 31-12 = 00:30 del 1-01 del año siguiente en Madrid.
  const newYearsEve = new Date('2026-12-31T23:30:00Z');

  it('el día y el mes ya han cambiado en Madrid aunque en UTC no', () => {
    expect(madridToday(0, lateNovember)).toBe('2026-12-01');
    expect(madridYearMonth(0, lateNovember)).toBe('2026-12');
    expect(madridYearMonthParts(lateNovember)).toEqual({ year: 2026, month: 12 });
    expect(madridMonthStart(0, lateNovember).toISOString()).toBe('2026-12-01T00:00:00.000Z');

    expect(madridToday(0, lateJuly)).toBe('2026-08-01');
    expect(madridYearMonth(0, lateJuly)).toBe('2026-08');

    expect(madridToday(0, newYearsEve)).toBe('2027-01-01');
    expect(madridYearMonthParts(newYearsEve)).toEqual({ year: 2027, month: 1 });
  });

  it('desplazamientos de días y meses', () => {
    expect(madridToday(-1, lateNovember)).toBe('2026-11-30');
    expect(madridToday(31, lateNovember)).toBe('2027-01-01');
    expect(madridDate(0, lateNovember).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(madridYearMonth(-1, lateNovember)).toBe('2026-11');
    expect(madridYearMonth(-12, lateNovember)).toBe('2025-12');
    expect(madridYearMonth(1, newYearsEve)).toBe('2027-02');
  });

  it('a mediodía coincide con UTC', () => {
    const noon = new Date('2026-11-15T12:00:00Z');
    expect(madridToday(0, noon)).toBe('2026-11-15');
    expect(madridYearMonth(0, noon)).toBe('2026-11');
  });
});
