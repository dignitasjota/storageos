import { todayInTimezone } from '../../format';
import { MARKETING_RENEWAL_SOON_DAYS, renewalDaysLeft } from '../renewal-soon';

const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe('renewalDaysLeft', () => {
  it('avisa de 0 a 7 días', () => {
    const today = day('2026-11-30');
    expect(renewalDaysLeft(day('2026-11-30'), today)).toBe(0);
    expect(renewalDaysLeft(day('2026-12-07'), today)).toBe(MARKETING_RENEWAL_SOON_DAYS);
    expect(renewalDaysLeft(day('2026-12-08'), today)).toBeNull();
    expect(renewalDaysLeft(day('2026-11-29'), today)).toBeNull();
  });

  it('cuenta desde el día de Madrid a las 23:30 UTC del 30-11', () => {
    // Ya es 1-12 en Madrid: una renovación el 8-12 está a 7 días (en UTC serían 8).
    const today = todayInTimezone('Europe/Madrid', new Date('2026-11-30T23:30:00Z'));
    expect(renewalDaysLeft(day('2026-12-08'), today)).toBe(7);
    expect(renewalDaysLeft(day('2026-11-30'), today)).toBeNull();
  });
});

describe('MARKETING_RENEWAL_SOON_DAYS', () => {
  it('«Hoy» y el aviso diario usan la misma constante', () => {
    expect(MARKETING_RENEWAL_SOON_DAYS).toBe(7);
  });
});
