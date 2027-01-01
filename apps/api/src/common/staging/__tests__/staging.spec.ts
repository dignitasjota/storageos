import net from 'node:net';

import {
  clearTenantRefreshCookie,
  readTenantRefreshCookie,
  setTenantRefreshCookie,
} from '../../cookies/tenant-refresh-cookie';
import {
  installEgressGuard,
  internalHosts,
  uninstallEgressGuard,
} from '../../recovery/egress-guard';
import { isStaging, prepareStaging, stagingProblems } from '../staging';

const good = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  APP_ENV: 'staging',
  DATABASE_URL: 'postgresql://app:x@staging-postgres:5432/storageos',
  DATABASE_ADMIN_URL: 'postgresql://admin:x@staging-postgres:5432/storageos',
  REDIS_HOST: 'staging-redis',
  MINIO_ENDPOINT: 'staging-minio',
  MINIO_PUBLIC_URL: 'https://files-staging.trasteros.pro',
  WEB_BASE_URL: 'https://staging.trasteros.pro',
  API_BASE_URL: 'https://api-staging.trasteros.pro',
  ALLOWED_ORIGINS: 'https://staging.trasteros.pro',
  SMTP_HOST: 'staging-mailpit',
  STRIPE_SECRET_KEY: 'sk_test_dummy',
});

describe('entorno de staging', () => {
  it('solo con APP_ENV=staging; un valor desconocido no pasa por producción', () => {
    expect(isStaging({ APP_ENV: ' Staging ' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(isStaging({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isStaging({ APP_ENV: 'production' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(() => isStaging({ APP_ENV: 'stagin' } as unknown as NodeJS.ProcessEnv)).toThrow(
      'APP_ENV',
    );
  });

  it('deja puestos todos los simuladores', () => {
    const env = good();
    prepareStaging(env);
    expect(env).toMatchObject({
      AEAT_MODE: 'stub',
      EMAIL_PROVIDER: 'smtp',
      LOCK_PROVIDER: 'stub',
      REDSYS_MODE: 'stub',
      WHATSAPP_BUSINESS_MODE: 'stub',
      AI_PROVIDER: 'stub',
    });
  });

  it.each([
    ['DATABASE_URL', 'postgresql://app:secreta@postgres:5432/storageos'],
    ['REDIS_HOST', 'redis'],
    ['MINIO_ENDPOINT', 'minio'],
    ['WEB_BASE_URL', 'https://trasteros.pro'],
    ['API_BASE_URL', 'https://api.trasteros.pro'],
    ['ALLOWED_ORIGINS', 'https://staging.trasteros.pro,https://trasteros.pro'],
    ['SMTP_HOST', 'smtp-relay.brevo.com'],
    ['BREVO_API_KEY', 'secreta'],
    ['AEAT_MODE', 'production'],
    ['EMAIL_PROVIDER', 'brevo'],
    ['LOCK_PROVIDER', 'mqtt'],
    ['STRIPE_SECRET_KEY', 'sk_live_secreta'],
    ['STAGING_ALLOWED_HOSTS', 'api.stripe.com'],
    ['ANTHROPIC_API_KEY', 'secreta'],
  ])('no arranca con %s de otro sitio, y no repite el valor', (name, value) => {
    const env = { ...good(), [name]: value };
    const problems = stagingProblems(env);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
    expect(problems[0]).not.toContain('secreta');
    expect(() => prepareStaging(env)).toThrow('no se arranca');
  });

  it('la IA de verdad exige clave y permiso de salida', () => {
    const env: NodeJS.ProcessEnv = {
      ...good(),
      ANTHROPIC_API_KEY: 'x',
      AI_PROVIDER: 'anthropic',
    };
    env.STAGING_ALLOWED_HOSTS = 'api.anthropic.com';
    prepareStaging(env);
    expect(env.AI_PROVIDER).toBe('anthropic');
    expect(internalHosts(env)).toContain('api.anthropic.com');
  });

  describe('con la aplicación en staging', () => {
    const before = process.env.APP_ENV;
    beforeAll(() => {
      process.env.APP_ENV = 'staging';
    });
    afterAll(() => {
      uninstallEgressGuard();
      if (before === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = before;
    });

    it('el cortafuegos admite Mailpit y nada de fuera', async () => {
      const hosts = internalHosts(good());
      expect(hosts).toContain('staging-mailpit');
      installEgressGuard(hosts);
      const message = await new Promise<string>((resolve) =>
        net.connect(443, 'fuera.invalid').on('error', (e) => resolve(e.message)),
      );
      expect(message).toBe('Staging: conexión saliente bloqueada hacia fuera.invalid');
    });

    it('su cookie no se confunde con la de producción, que llega a la vez', () => {
      const cookie = jest.fn();
      const clearCookie = jest.fn();
      const res = { cookie, clearCookie } as never;
      const config = {
        get: (k: string) =>
          ({ COOKIE_DOMAIN: 'trasteros.pro', COOKIE_SECURE: true, COOKIE_SAMESITE: 'lax' })[k] ??
          60,
      } as never;
      setTenantRefreshCookie(res, config, 'token');
      const [session, mark] = cookie.mock.calls;
      expect(session.slice(0, 2)).toEqual(['stg_refresh_token', 'token']);
      expect(session[2].domain).toBeUndefined();
      expect(session[2].httpOnly).toBe(true);
      // La marca para la web no lleva el token.
      expect(mark.slice(0, 2)).toEqual(['stg_session', '1']);
      expect(mark[2].domain).toBe('trasteros.pro');

      const production = { cookies: { refresh_token: 'de-produccion' } } as never;
      expect(readTenantRefreshCookie(production)).toBeUndefined();
      clearTenantRefreshCookie(res, config);
      expect(clearCookie.mock.calls.map((c) => c[0])).toEqual(['stg_refresh_token', 'stg_session']);
    });
  });
});
