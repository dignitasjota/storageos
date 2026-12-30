import {
  RecoveryBlockedError,
  recoveryWorkerReady,
  resetRecoveryRestrictionsForTests,
  uninstallRecoveryFetchGuard,
} from '../../../common/recovery/recovery-gate';
import { applyRecoveryBeforeStart } from '../recovery-queue-control';

// Redis caído: cualquier Queue no puede leer su cliente.
jest.mock('bullmq', () => {
  const actual = jest.requireActual('bullmq');
  class FailingQueue {
    constructor(_name: string) {}
    get client(): Promise<never> {
      return Promise.reject(new Error('redis caído'));
    }
    isPaused(): Promise<boolean> {
      return Promise.reject(new Error('redis caído'));
    }
    async close(): Promise<void> {}
  }
  return { ...actual, Queue: FailingQueue };
});

describe('fallo de Redis durante el arranque', () => {
  beforeEach(() => resetRecoveryRestrictionsForTests());
  afterEach(() => uninstallRecoveryFetchGuard());

  it('en recuperación: reintenta, lanza y NO marca el worker como listo', async () => {
    const logs: string[] = [];
    const env = {
      RECOVERY_WORKER_MODE: 'true',
      RECOVERY_QUEUE_ALLOWLIST: 'none',
    } as NodeJS.ProcessEnv;
    await expect(
      applyRecoveryBeforeStart(env, { attempts: 2, delayMs: 0, log: (m) => logs.push(m) }),
    ).rejects.toThrow(/no se pudieron aplicar las pausas/);
    expect(logs.filter((m) => m.includes('intento')).length).toBe(2);
    expect(recoveryWorkerReady(env)).toBe(false);
  });

  it('aun así bloquea las salidas externas desde el arranque', async () => {
    const env = {
      RECOVERY_WORKER_MODE: 'true',
      RECOVERY_QUEUE_ALLOWLIST: 'none',
    } as NodeJS.ProcessEnv;
    globalThis.fetch = jest.fn() as unknown as typeof fetch;
    await expect(
      applyRecoveryBeforeStart(env, { attempts: 1, delayMs: 0, log: () => {} }),
    ).rejects.toThrow();
    await expect(fetch('https://api.stripe.com/v1')).rejects.toBeInstanceOf(RecoveryBlockedError);
  });
});
