import { occupancyMonthsBack } from '../generators/analytics-month.generator';

describe('occupancyMonthsBack', () => {
  // Informe de noviembre: el mes anterior es octubre.
  const october = new Date(Date.UTC(2026, 9, 1));

  it('a media tarde del 30-11: noviembre y octubre (2 meses)', () => {
    expect(occupancyMonthsBack(october, 'Europe/Madrid', new Date('2026-11-30T15:00:00Z'))).toBe(2);
  });

  it('a las 23:30 UTC del 30-11 ya es diciembre en Madrid (3 meses)', () => {
    // En UTC seguiría siendo noviembre y faltaría un mes de historial.
    expect(occupancyMonthsBack(october, 'Europe/Madrid', new Date('2026-11-30T23:30:00Z'))).toBe(3);
  });

  it('en verano (22:30 UTC del 31-07 = 1-08 en Madrid)', () => {
    const june = new Date(Date.UTC(2026, 5, 1));
    expect(occupancyMonthsBack(june, 'Europe/Madrid', new Date('2026-07-31T22:30:00Z'))).toBe(3);
  });

  it('respeta la zona del negocio', () => {
    // 23:30 UTC del 30-11 sigue siendo noviembre en Canarias (UTC+0).
    expect(occupancyMonthsBack(october, 'Atlantic/Canary', new Date('2026-11-30T23:30:00Z'))).toBe(
      2,
    );
  });
});
