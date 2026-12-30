import {
  RECOVERY_READY_MAX_AGE_MS,
  recoveryWorkerReady,
  resetRecoveryRestrictionsForTests,
} from '../../../common/recovery/recovery-gate';
import { WORKER_QUEUES, parseRecoveryWorkerPlan } from '../../../config/recovery-worker';
import {
  RECOVERY_PLAN_KEY,
  recoveryPauseMarkerKey,
  recoveryPlanStamp,
} from '../recovery-queue-control';
import { RecoveryWatchdog, verifyRecoveryState } from '../recovery-watchdog';

const ENV = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'billing',
} as NodeJS.ProcessEnv;
const PLAN = parseRecoveryWorkerPlan(ENV);
const STAMP = recoveryPlanStamp(PLAN)!;

/** Estado de Redis en memoria: pausas (`bull:<q>:meta`), marcadores y plan. */
function fakeRedis(
  state: { plan?: boolean; paused?: boolean; markers?: boolean; fail?: boolean } = {},
) {
  const keys = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const apply = () => {
    if (state.plan !== false) keys.set(RECOVERY_PLAN_KEY, STAMP);
    for (const q of WORKER_QUEUES) {
      if (q === 'billing') continue;
      if (state.paused !== false) hashes.set(`bull:${q}:meta`, { paused: '1' });
      if (state.markers !== false) keys.set(recoveryPauseMarkerKey(q), 'x');
    }
  };
  apply();
  const r = {
    keys,
    hashes,
    get: jest.fn(async (k: string) => {
      if (state.fail) throw new Error('redis caído');
      return keys.get(k) ?? null;
    }),
    exists: jest.fn(async (k: string) => {
      if (state.fail) throw new Error('redis caído');
      return keys.has(k) ? 1 : 0;
    }),
    hget: jest.fn(async (k: string, f: string) => {
      if (state.fail) throw new Error('redis caído');
      return hashes.get(k)?.[f] ?? null;
    }),
    /** Reaplica el plan completo como lo haría applyRecoveryQueuePlan. */
    restore: () => apply(),
  };
  return r;
}

describe('verifyRecoveryState', () => {
  it('sin problemas con el plan completo', async () => {
    expect(await verifyRecoveryState(fakeRedis(), PLAN)).toEqual([]);
  });

  it('detecta plan borrado, colas no pausadas y marcadores perdidos', async () => {
    const problems = await verifyRecoveryState(
      fakeRedis({ plan: false, paused: false, markers: false }),
      PLAN,
    );
    expect(problems).toContain('plan_missing_or_changed');
    expect(problems).toContain('queue_not_paused:dunning');
    expect(problems.filter((p) => p.startsWith('marker'))).toEqual([]);
  });
});

describe('RecoveryWatchdog', () => {
  const logs: string[] = [];
  const env = { ...ENV };
  beforeEach(() => {
    resetRecoveryRestrictionsForTests();
    logs.length = 0;
  });

  it('estado correcto: no reaplica y el worker queda listo', async () => {
    const r = fakeRedis();
    const apply = jest.fn(async () => undefined);
    const wd = new RecoveryWatchdog({ env, reader: r, apply, log: (m) => logs.push(m) });
    expect(await wd.tick()).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    expect(recoveryWorkerReady(env)).toBe(true);
  });

  it('plan borrado: reaplica el plan, recupera la readiness', async () => {
    const r = fakeRedis({ plan: false });
    const apply = jest.fn(async () => r.restore());
    const wd = new RecoveryWatchdog({ env, reader: r, apply, log: (m) => logs.push(m) });
    expect(await wd.tick()).toBe(true);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(recoveryWorkerReady(env)).toBe(true);
    expect(logs.join(' ')).toContain('plan_missing_or_changed');
  });

  it('Redis no responde: NO listo y no reanuda nada', async () => {
    const r = fakeRedis({ fail: true });
    const apply = jest.fn(async () => undefined);
    const wd = new RecoveryWatchdog({ env, reader: r, apply, log: (m) => logs.push(m) });
    expect(await wd.tick()).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(recoveryWorkerReady(env)).toBe(false);
  });

  it('la readiness caduca si la verificación deja de llegar', async () => {
    const r = fakeRedis();
    const wd = new RecoveryWatchdog({
      env,
      reader: r,
      apply: jest.fn(async () => undefined),
      log: () => undefined,
    });
    await wd.tick();
    const later = Date.now() + RECOVERY_READY_MAX_AGE_MS + 1000;
    expect(recoveryWorkerReady(env, later)).toBe(false);
  });

  it('modo normal: no toca nada', async () => {
    const r = fakeRedis({ plan: false });
    const apply = jest.fn(async () => undefined);
    const wd = new RecoveryWatchdog({
      env: {} as NodeJS.ProcessEnv,
      reader: r,
      apply,
      log: () => undefined,
    });
    expect(await wd.tick()).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });
});
