import { describe, expect, it } from 'vitest';

import { formatSpainDateTime, isoToZonedParts, zonedWallTimeToIso } from './spain-time';

describe('hora de España', () => {
  it('convierte la hora de reloj de España al instante en invierno y en verano', () => {
    expect(zonedWallTimeToIso('2026-12-18', '09:30')).toBe('2026-12-18T08:30:00.000Z');
    expect(zonedWallTimeToIso('2026-07-01', '09:00')).toBe('2026-07-01T07:00:00.000Z');
    // Medianoche: el día anterior en UTC.
    expect(zonedWallTimeToIso('2026-07-01', '00:30')).toBe('2026-06-30T22:30:00.000Z');
  });

  it('el día del cambio de hora de marzo: la hora que se salta pasa a la siguiente', () => {
    // 29-3-2026: a las 02:00 se adelanta a las 03:00.
    expect(zonedWallTimeToIso('2026-03-29', '01:30')).toBe('2026-03-29T00:30:00.000Z');
    expect(zonedWallTimeToIso('2026-03-29', '02:30')).toBe('2026-03-29T01:30:00.000Z');
    expect(zonedWallTimeToIso('2026-03-29', '03:30')).toBe('2026-03-29T01:30:00.000Z');
    expect(zonedWallTimeToIso('2026-03-29', '09:00')).toBe('2026-03-29T07:00:00.000Z');
  });

  it('el día del cambio de hora de octubre: la hora repetida es la primera vez', () => {
    // 25-10-2026: a las 03:00 vuelve a las 02:00.
    expect(zonedWallTimeToIso('2026-10-25', '02:30')).toBe('2026-10-25T00:30:00.000Z');
    expect(zonedWallTimeToIso('2026-10-25', '09:00')).toBe('2026-10-25T08:00:00.000Z');
  });

  it('vuelve del instante a la hora de España (ida y vuelta)', () => {
    expect(isoToZonedParts('2026-12-18T08:30:00.000Z')).toEqual({
      date: '2026-12-18',
      time: '09:30',
    });
    expect(isoToZonedParts('2026-06-30T22:30:00.000Z')).toEqual({
      date: '2026-07-01',
      time: '00:30',
    });
    for (const [date, time] of [
      ['2026-01-15', '23:30'],
      ['2026-08-31', '00:00'],
      ['2026-10-25', '09:00'],
    ] as const) {
      expect(isoToZonedParts(zonedWallTimeToIso(date, time))).toEqual({ date, time });
    }
  });

  it('formatea en hora de España', () => {
    expect(formatSpainDateTime('2026-12-18T08:30:00.000Z')).toBe('18/12/2026, 09:30');
    expect(formatSpainDateTime(null)).toBe('—');
    expect(formatSpainDateTime('no')).toBe('—');
  });
});
