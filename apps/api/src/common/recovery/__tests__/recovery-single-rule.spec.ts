import { recoveryAccessBlockGuard } from '../recovery-access-block';
import { assertRecoveryChargeAllowed, assertRecoveryWriteAllowed } from '../recovery-charge-guard';
import { recoveryBlocksExternal } from '../recovery-gate';
import { recoveryPublicWriteBlockGuard } from '../recovery-public-write-block';
import { recoveryWebhookBlockGuard } from '../recovery-webhook-block';

const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
});

/** true si la guarda corta la petición. */
function blocks(guard: typeof recoveryWebhookBlockGuard, method: string, path: string): boolean {
  const next = jest.fn();
  const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  guard({ method, path } as never, res as never, next);
  return next.mock.calls.length === 0;
}

describe('una sola regla para las dos variables de recuperación', () => {
  it.each([
    [{}, false],
    [{ RECOVERY_READ_ONLY: 'false', RECOVERY_WORKER_MODE: 'false' }, false],
    [{ RECOVERY_READ_ONLY: 'true' }, true],
    [{ RECOVERY_WORKER_MODE: 'true' }, true],
    [{ RECOVERY_READ_ONLY: 'si' }, true],
  ])('%j → %s', (env, expected) => {
    expect(recoveryBlocksExternal(env as NodeJS.ProcessEnv)).toBe(expected);
  });

  it.each([{ RECOVERY_READ_ONLY: 'true' }, { RECOVERY_WORKER_MODE: 'true' }])(
    'con %j se cortan webhooks, accesos, escrituras públicas y cobros',
    (env) => {
      delete process.env.RECOVERY_READ_ONLY;
      delete process.env.RECOVERY_WORKER_MODE;
      Object.assign(process.env, env);
      expect(blocks(recoveryWebhookBlockGuard, 'POST', '/webhooks/stripe')).toBe(true);
      expect(blocks(recoveryAccessBlockGuard, 'POST', '/v1/gateway/events')).toBe(true);
      expect(blocks(recoveryPublicWriteBlockGuard, 'GET', '/v1/public/campaign-click/x')).toBe(
        true,
      );
      expect(() => assertRecoveryChargeAllowed('cobrar')).toThrow('Modo recuperación');
      expect(() => assertRecoveryWriteAllowed('escribir')).toThrow('Modo recuperación');
    },
  );
});
