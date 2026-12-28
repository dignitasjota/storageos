import { resolveOriginPolicy, toOrigin } from '../origin-policy';

import type { Env } from '../../../config/env.schema';
import type { ConfigService } from '@nestjs/config';

function config(values: Partial<Env>): ConfigService<Env, true> {
  const all = {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: ['https://trasteros.pro'],
    WEB_BASE_URL: 'https://trasteros.pro',
    ORIGIN_PROTECTION: 'on',
    ...values,
  } as Record<string, unknown>;
  return { get: (key: string) => all[key] } as unknown as ConfigService<Env, true>;
}

describe('resolveOriginPolicy', () => {
  it('junta ALLOWED_ORIGINS y WEB_BASE_URL, normalizados y sin repetir', () => {
    const policy = resolveOriginPolicy(
      config({
        ALLOWED_ORIGINS: ['https://Trasteros.pro/', 'no-es-una-url'],
        WEB_BASE_URL: 'https://app.trasteros.pro/panel',
      }),
    );
    expect(policy.panelOrigins).toEqual(['https://trasteros.pro', 'https://app.trasteros.pro']);
    expect(policy.protect).toBe(true);
  });

  it('en producción con todo en localhost no exige el origen', () => {
    const policy = resolveOriginPolicy(
      config({
        ALLOWED_ORIGINS: ['http://localhost:3000'],
        WEB_BASE_URL: 'http://localhost:3000',
      }),
    );
    expect(policy).toMatchObject({ protect: false, disabledReason: 'misconfigured' });
  });

  it('con una sola de las dos variables bien puesta, sí exige', () => {
    const policy = resolveOriginPolicy(config({ ALLOWED_ORIGINS: ['http://localhost:3000'] }));
    expect(policy.protect).toBe(true);
  });

  it('en desarrollo, localhost es lo normal y se exige', () => {
    const policy = resolveOriginPolicy(
      config({
        NODE_ENV: 'development',
        ALLOWED_ORIGINS: ['http://localhost:3000'],
        WEB_BASE_URL: 'http://localhost:3000',
      }),
    );
    expect(policy.protect).toBe(true);
  });

  it.each(['off', ' OFF '])('ORIGIN_PROTECTION=%s la apaga', (value) => {
    expect(resolveOriginPolicy(config({ ORIGIN_PROTECTION: value }))).toMatchObject({
      protect: false,
      disabledReason: 'switched_off',
    });
  });

  it('cualquier otro valor la deja encendida', () => {
    expect(resolveOriginPolicy(config({ ORIGIN_PROTECTION: '' })).protect).toBe(true);
  });

  it('un origen "null" (marco aislado) no es un origen', () => {
    expect(toOrigin('null')).toBeNull();
    expect(toOrigin('data:text/html,x')).toBeNull();
  });
});
