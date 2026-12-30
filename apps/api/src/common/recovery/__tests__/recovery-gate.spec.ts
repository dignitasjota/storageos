import {
  assertRecoveryExternalAllowed,
  installRecoveryFetchGuard,
  markRecoveryRestrictionsApplied,
  parseAllowedOutboundHosts,
  RecoveryBlockedError,
  recoveryWorkerReady,
  resetRecoveryRestrictionsForTests,
  uninstallRecoveryFetchGuard,
} from '../recovery-gate';
import { recoveryGuardedStripeHttpClient } from '../stripe-http-client';

const ACTIVE = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'none',
} as NodeJS.ProcessEnv;
const INACTIVE = {} as NodeJS.ProcessEnv;
const INVALID = { RECOVERY_WORKER_MODE: 'true' } as NodeJS.ProcessEnv;

describe('bloqueo de llamadas externas', () => {
  it('no bloquea en modo normal y bloquea con código recovery_blocked en recuperación', () => {
    expect(() => assertRecoveryExternalAllowed('stripe', INACTIVE)).not.toThrow();
    try {
      assertRecoveryExternalAllowed('stripe', ACTIVE);
      throw new Error('debía lanzar');
    } catch (err) {
      expect(err).toBeInstanceOf(RecoveryBlockedError);
      expect((err as RecoveryBlockedError).code).toBe('recovery_blocked');
      expect((err as RecoveryBlockedError).message).toContain('stripe');
    }
  });

  it('bloquea también con plan inválido (fallo seguro)', () => {
    expect(() => assertRecoveryExternalAllowed('redsys', INVALID)).toThrow(RecoveryBlockedError);
  });

  it('el cliente HTTP de Stripe rechaza sin llamar al transporte en recuperación', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'none';
    try {
      const client = recoveryGuardedStripeHttpClient() as unknown as {
        makeRequest: (...a: unknown[]) => Promise<unknown>;
      };
      await expect(
        client.makeRequest('api.stripe.com', '443', '/v1/charges', 'POST', {}, '', 'https', 1000),
      ).rejects.toBeInstanceOf(RecoveryBlockedError);
    } finally {
      delete process.env.RECOVERY_WORKER_MODE;
      delete process.env.RECOVERY_QUEUE_ALLOWLIST;
    }
  });
});

describe('readiness', () => {
  beforeEach(() => resetRecoveryRestrictionsForTests());

  it('en modo normal siempre está listo', () => {
    expect(recoveryWorkerReady(INACTIVE)).toBe(true);
  });

  it('en recuperación no está listo hasta que las restricciones están aplicadas', () => {
    expect(recoveryWorkerReady(ACTIVE)).toBe(false);
    markRecoveryRestrictionsApplied();
    expect(recoveryWorkerReady(ACTIVE)).toBe(true);
  });

  it('con plan inválido nunca está listo, aunque las pausas estén aplicadas', () => {
    markRecoveryRestrictionsApplied();
    expect(recoveryWorkerReady(INVALID)).toBe(false);
  });
});

describe('allowlist de hosts salientes', () => {
  it('vacía por defecto; normaliza mayúsculas y espacios', () => {
    expect(parseAllowedOutboundHosts(undefined).size).toBe(0);
    expect(parseAllowedOutboundHosts(' MinIO.local , , api.x ')).toEqual(
      new Set(['minio.local', 'api.x']),
    );
  });
});

describe('guard de fetch', () => {
  const original = globalThis.fetch;
  afterEach(() => {
    uninstallRecoveryFetchGuard();
    globalThis.fetch = original;
  });

  it('no se instala en modo normal', () => {
    const spy = jest.fn();
    globalThis.fetch = spy as unknown as typeof fetch;
    expect(installRecoveryFetchGuard(INACTIVE)).toBe(false);
    expect(globalThis.fetch).toBe(spy);
  });

  it('en recuperación bloquea salidas a cualquier host y deja pasar solo los permitidos', async () => {
    const base = jest.fn(async () => new Response('ok'));
    globalThis.fetch = base as unknown as typeof fetch;
    installRecoveryFetchGuard({
      RECOVERY_WORKER_MODE: 'true',
      RECOVERY_QUEUE_ALLOWLIST: 'none',
      RECOVERY_ALLOWED_OUTBOUND_HOSTS: 'device.local',
    } as NodeJS.ProcessEnv);

    await expect(fetch('https://api.stripe.com/v1/charges')).rejects.toBeInstanceOf(
      RecoveryBlockedError,
    );
    await expect(fetch('https://api.brevo.com/v3/smtp/email')).rejects.toBeInstanceOf(
      RecoveryBlockedError,
    );
    expect(base).not.toHaveBeenCalled();

    await fetch('http://device.local/cgi-bin/x');
    expect(base).toHaveBeenCalledTimes(1);
  });

  it('una URL no válida también se bloquea (fallo seguro)', async () => {
    globalThis.fetch = jest.fn() as unknown as typeof fetch;
    installRecoveryFetchGuard(ACTIVE);
    await expect(fetch('no-es-una-url')).rejects.toBeInstanceOf(RecoveryBlockedError);
  });

  it('uninstall restaura fetch original', () => {
    const base = jest.fn();
    globalThis.fetch = base as unknown as typeof fetch;
    installRecoveryFetchGuard(ACTIVE);
    uninstallRecoveryFetchGuard();
    expect(globalThis.fetch).toBe(base);
  });
});
