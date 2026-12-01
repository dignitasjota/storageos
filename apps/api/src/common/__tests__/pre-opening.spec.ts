import { preOpeningDeadlinePassed } from '../pre-opening';

const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe('preOpeningDeadlinePassed', () => {
  const deadline = day('2026-11-30');

  it('no vence durante el día límite en Madrid aunque en UTC ya haya empezado', () => {
    expect(
      preOpeningDeadlinePassed(deadline, 'Europe/Madrid', new Date('2026-11-30T00:30:00Z')),
    ).toBe(false);
    expect(
      preOpeningDeadlinePassed(deadline, 'Europe/Madrid', new Date('2026-11-30T22:59:00Z')),
    ).toBe(false);
  });

  it('vence al acabar el día límite en Madrid (23:30 UTC del 30-11 ya es 1-12)', () => {
    expect(
      preOpeningDeadlinePassed(deadline, 'Europe/Madrid', new Date('2026-11-30T23:30:00Z')),
    ).toBe(true);
  });

  it('en verano Madrid va dos horas por delante', () => {
    const summer = day('2026-07-31');
    expect(
      preOpeningDeadlinePassed(summer, 'Europe/Madrid', new Date('2026-07-31T21:59:00Z')),
    ).toBe(false);
    expect(
      preOpeningDeadlinePassed(summer, 'Europe/Madrid', new Date('2026-07-31T22:30:00Z')),
    ).toBe(true);
  });

  it('cada local con su zona: en Canarias aún es el día límite', () => {
    const now = new Date('2026-11-30T23:30:00Z');
    expect(preOpeningDeadlinePassed(deadline, 'Atlantic/Canary', now)).toBe(false);
    expect(
      preOpeningDeadlinePassed(deadline, 'Atlantic/Canary', new Date('2026-12-01T00:30:00Z')),
    ).toBe(true);
  });
});
