import { describe, expect, it } from 'vitest';

import {
  effectiveAiMonthlyLimit,
  parseAiLimitInput,
  UpdatePlatformAiSettingsSchema,
} from './limits';

describe('límites del asistente IA: 0 bloquea y vacío es sin tope', () => {
  it('lee un campo sin convertir lo mal escrito en 0', () => {
    expect(parseAiLimitInput('')).toEqual({ ok: true, value: null });
    expect(parseAiLimitInput('  ')).toEqual({ ok: true, value: null });
    expect(parseAiLimitInput('0')).toEqual({ ok: true, value: 0 });
    expect(parseAiLimitInput(' 300 ')).toEqual({ ok: true, value: 300 });
    for (const bad of ['-1', 'abc', '2,5', '1e3']) {
      expect(parseAiLimitInput(bad)).toEqual({ ok: false });
    }
    expect(parseAiLimitInput('1001', 1000)).toEqual({ ok: false });
  });

  it('el propio manda sobre el del plan y este sobre el general; los extras suman', () => {
    const base = { planLimits: { pro: 500 }, planSlug: 'pro', general: 300 };
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: null })).toBe(500);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 10, extra: 500 })).toBe(510);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: 0 })).toBe(0);
    expect(effectiveAiMonthlyLimit({ ...base, tenantLimit: null, planSlug: 'basic' })).toBe(300);
    expect(
      effectiveAiMonthlyLimit({ ...base, tenantLimit: null, planSlug: 'basic', general: null }),
    ).toBeNull();
  });

  it('el API admite vacío (null) y 0, y exige una clave entera', () => {
    const ok = UpdatePlatformAiSettingsSchema.parse({
      monthlyQueryLimit: null,
      webVisitorDailyLimit: 0,
      apiKey: '',
    });
    expect(ok).toMatchObject({ monthlyQueryLimit: null, webVisitorDailyLimit: 0 });
    expect(UpdatePlatformAiSettingsSchema.safeParse({ apiKey: 'sk-ant-corta' }).success).toBe(
      false,
    );
  });
});
