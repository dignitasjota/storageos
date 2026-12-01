import {
  madridAt,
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

  it('el día 1 de madrugada: «ayer» y «hace unos días» son del mes anterior', () => {
    expect(madridToday(-1, lateNovember)).toBe('2026-11-30');
    expect(madridYearMonth(-1, lateNovember)).toBe('2026-11');
    // Lo que el API cuenta como «este mes» empieza el 1 a las 00:00 de Madrid,
    // que en UTC es el día anterior a las 23:00: dos minutos antes de las 00:30
    // sigue dentro, tres horas antes ya no.
    const monthStartUtc = madridAt(0, 0, 0, lateNovember);
    expect(monthStartUtc.toISOString()).toBe('2026-11-30T23:00:00.000Z');
    expect(lateNovember.getTime() - 2 * 60_000).toBeGreaterThanOrEqual(monthStartUtc.getTime());
    expect(lateNovember.getTime() - 3 * 3_600_000).toBeLessThan(monthStartUtc.getTime());
  });

  it('el lunes de madrugada sigue siendo lunes en Madrid', () => {
    // 23:30 UTC del domingo 29-11 = 00:30 del lunes 30-11 en Madrid.
    const mondayEarly = new Date('2026-11-29T23:30:00Z');
    expect(madridToday(0, mondayEarly)).toBe('2026-11-30');
    expect(new Date(`${madridToday(0, mondayEarly)}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(madridToday(-1, mondayEarly)).toBe('2026-11-29');
  });

  it('el 1 de enero: año nuevo y «ayer» del año anterior', () => {
    expect(madridToday(-1, newYearsEve)).toBe('2026-12-31');
    expect(madridYearMonth(-1, newYearsEve)).toBe('2026-12');
    expect(madridAt(9, 0, 0, newYearsEve).toISOString()).toBe('2027-01-01T08:00:00.000Z');
  });

  it('los días de cambio de hora suman días de calendario, no 24 h', () => {
    // El último domingo de marzo (29-03-2026) tiene 23 h: el sábado a las
    // 23:30 más 24 h ya es lunes.
    const saturdayBeforeSpring = new Date('2026-03-28T22:30:00Z');
    expect(madridToday(1, saturdayBeforeSpring)).toBe('2026-03-29');
    const viaMs = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
      new Date(saturdayBeforeSpring.getTime() + 86_400_000),
    );
    expect(viaMs).toBe('2026-03-30');
    // El último domingo de octubre (25-10-2026) tiene 25 h: el domingo a las
    // 23:30 menos 24 h aún es domingo.
    const sundayAfterFall = new Date('2026-10-25T22:30:00Z');
    expect(madridToday(-1, sundayAfterFall)).toBe('2026-10-24');
    const backViaMs = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(
      new Date(sundayAfterFall.getTime() - 86_400_000),
    );
    expect(backViaMs).toBe('2026-10-25');
  });

  it('madridAt: la hora local del día de Madrid, también con cambio de hora', () => {
    // A las 00:30 del 1-12 las 8 de «hoy» son las del 1-12, no las del 30-11.
    expect(madridAt(8, 0, 0, lateNovember).toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(madridAt(8, 0, 0, lateJuly).toISOString()).toBe('2026-08-01T06:00:00.000Z');
    expect(madridAt(10, 0, -1, lateNovember).toISOString()).toBe('2026-11-30T09:00:00.000Z');
    // Domingo de marzo: a las 8 ya es verano (UTC+2); las 2:30 no existen.
    const spring = new Date('2026-03-29T10:00:00Z');
    expect(madridAt(8, 0, 0, spring).toISOString()).toBe('2026-03-29T06:00:00.000Z');
    expect(madridAt(1, 30, 0, spring).toISOString()).toBe('2026-03-29T00:30:00.000Z');
    expect(() => madridAt(2, 30, 0, spring)).toThrow();
    // Domingo de octubre: a las 9 ya es invierno (UTC+1).
    const fall = new Date('2026-10-25T10:00:00Z');
    expect(madridAt(9, 0, 0, fall).toISOString()).toBe('2026-10-25T08:00:00.000Z');
  });

  it('a mediodía coincide con UTC', () => {
    const noon = new Date('2026-11-15T12:00:00Z');
    expect(madridToday(0, noon)).toBe('2026-11-15');
    expect(madridYearMonth(0, noon)).toBe('2026-11');
  });
});
