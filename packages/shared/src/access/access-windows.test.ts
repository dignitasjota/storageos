import { describe, expect, it } from 'vitest';

import {
  ACCESS_WINDOW_END_OF_DAY,
  AccessWindowSchema,
  isValidAccessWindowRange,
  isWithinAccessWindows,
} from './index';

const MON = 1;

describe('franjas horarias de acceso', () => {
  it('con fin 24:00 el minuto 23:59 queda dentro', () => {
    const windows = [{ days: [MON], start: '00:00', end: ACCESS_WINDOW_END_OF_DAY }];
    expect(isWithinAccessWindows(windows, MON, 23 * 60 + 59)).toBe(true);
    expect(isWithinAccessWindows(windows, MON, 0)).toBe(true);
  });

  it('con fin 23:59 el último minuto queda fuera (por eso existe 24:00)', () => {
    const windows = [{ days: [MON], start: '00:00', end: '23:59' }];
    expect(isWithinAccessWindows(windows, MON, 23 * 60 + 59)).toBe(false);
  });

  it('una franja hasta las 24:00 no abarca el día siguiente', () => {
    const windows = [{ days: [MON], start: '20:00', end: '24:00' }];
    expect(isWithinAccessWindows(windows, MON, 0)).toBe(false);
    expect(isWithinAccessWindows(windows, 2, 0)).toBe(false);
    expect(isWithinAccessWindows(windows, MON, 20 * 60)).toBe(true);
  });

  it('valida 24:00 solo como fin', () => {
    expect(
      AccessWindowSchema.safeParse({ days: [MON], start: '08:00', end: '24:00' }).success,
    ).toBe(true);
    expect(
      AccessWindowSchema.safeParse({ days: [MON], start: '24:00', end: '24:00' }).success,
    ).toBe(false);
    expect(
      AccessWindowSchema.safeParse({ days: [MON], start: '08:00', end: '24:01' }).success,
    ).toBe(false);
    expect(
      AccessWindowSchema.safeParse({ days: [MON], start: '20:00', end: '08:00' }).success,
    ).toBe(false);
    expect(
      AccessWindowSchema.safeParse({ days: [MON], start: '23:59', end: '24:00' }).success,
    ).toBe(true);
  });

  it('compara por minutos', () => {
    expect(isValidAccessWindowRange('23:00', '24:00')).toBe(true);
    expect(isValidAccessWindowRange('10:00', '10:00')).toBe(false);
  });
});
