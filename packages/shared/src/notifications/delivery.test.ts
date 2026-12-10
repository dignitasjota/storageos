import { describe, expect, it } from 'vitest';

import { describePushDevice, isStaffPushType } from '../push';

import {
  noticeGroupOf,
  quietMinutesLeft,
  resolveNoticeDelivery,
  UpdateNoticePrefsSchema,
  wantsNotice,
} from './preferences';

const night = { enabled: true, from: '22:00', to: '08:00' };
const at = (h: number, m = 0) => h * 60 + m;

describe('cuándo llegan los avisos', () => {
  it('sin elegir nada no hay silencio ni agrupado', () => {
    expect(resolveNoticeDelivery({})).toEqual({
      grouping: false,
      quiet: { enabled: false, from: '22:00', to: '08:00' },
    });
    expect(resolveNoticeDelivery({ delivery: { grouping: 'sí' } }).grouping).toBe(false);
  });

  it('cuenta lo que queda de silencio, también cruzando la medianoche', () => {
    expect(quietMinutesLeft(night, at(23))).toBe(9 * 60);
    expect(quietMinutesLeft(night, at(7, 30))).toBe(30);
    expect(quietMinutesLeft(night, at(8))).toBe(0);
    expect(quietMinutesLeft(night, at(21, 59))).toBe(0);
    expect(quietMinutesLeft({ enabled: true, from: '14:00', to: '16:00' }, at(15))).toBe(60);
    expect(quietMinutesLeft({ ...night, enabled: false }, at(23))).toBe(0);
  });

  it('rechaza horas mal escritas o iguales', () => {
    const bad = (quiet: unknown) =>
      UpdateNoticePrefsSchema.safeParse({ delivery: { quiet } }).success;
    expect(bad({ enabled: true, from: '25:00', to: '08:00' })).toBe(false);
    expect(bad({ enabled: true, from: '08:00', to: '08:00' })).toBe(false);
    expect(bad({ enabled: true, from: '22:00', to: '08:00' })).toBe(true);
  });

  it('lo que pide actuar llega al móvil, según permisos', () => {
    for (const type of [
      'contract.withdrawn',
      'lead.reply',
      'waitlist.match',
      'waitlist.no_reply',
    ]) {
      expect(isStaffPushType(type)).toBe(true);
      expect(noticeGroupOf(type)).not.toBeNull();
      expect(wantsNotice({}, 'push', type, [])).toBe(false);
    }
    expect(wantsNotice({}, 'push', 'lead.reply', ['leads:read'])).toBe(true);
  });

  it('pone nombre a cada dispositivo', () => {
    expect(
      describePushDevice(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari en iPhone');
    expect(
      describePushDevice(
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36',
      ),
    ).toBe('Chrome en Android');
    expect(describePushDevice(null)).toBe('Dispositivo');
  });
});
