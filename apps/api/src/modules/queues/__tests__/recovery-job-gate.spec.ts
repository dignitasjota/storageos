import { DelayedError, type Job } from 'bullmq';

import {
  RECOVERY_BLOCKED_DELAY_MS,
  parseRecoveryWorkerPlan,
} from '../../../config/recovery-worker';
import { gateRecoveryJob, gatedProcessor } from '../recovery-job-gate';
import { RECOVERY_PLAN_KEY, recoveryPlanStamp } from '../recovery-queue-control';

const ALLOW_BILLING = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'billing',
} as NodeJS.ProcessEnv;
const ALLOW_NONE = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'none',
} as NodeJS.ProcessEnv;
const INVALID = {
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'no-existe',
} as NodeJS.ProcessEnv;
const NORMAL = {} as NodeJS.ProcessEnv;

/** Lector de Redis en memoria; `fail` simula Redis caído. */
function reader(values: Record<string, string | null> = {}, fail = false) {
  return {
    get: jest.fn(async (key: string) => {
      if (fail) throw new Error('redis caído');
      return values[key] ?? null;
    }),
  };
}

const stampBilling = recoveryPlanStamp(parseRecoveryWorkerPlan(ALLOW_BILLING))!;

describe('gateRecoveryJob', () => {
  it('modo normal: permite sin leer Redis', async () => {
    const r = reader();
    const d = await gateRecoveryJob({ queueName: 'dunning', jobName: 'x', env: NORMAL, redis: r });
    expect(d).toEqual({ allowed: true });
    expect(r.get).not.toHaveBeenCalled();
  });

  it('plan inválido: deniega', async () => {
    const d = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'invoice-pdf',
      env: INVALID,
      redis: reader({ [RECOVERY_PLAN_KEY]: stampBilling }),
    });
    expect(d).toEqual({ allowed: false, reason: 'plan_invalid' });
  });

  it('cola no autorizada: deniega aunque el plan exista', async () => {
    const d = await gateRecoveryJob({
      queueName: 'dunning',
      jobName: 'daily',
      env: ALLOW_BILLING,
      redis: reader({ [RECOVERY_PLAN_KEY]: stampBilling }),
    });
    expect(d).toEqual({ allowed: false, reason: 'queue_not_allowed' });
  });

  it('billing: solo el PDF de factura, no la recurrente', async () => {
    const r = reader({ [RECOVERY_PLAN_KEY]: stampBilling });
    const pdf = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'invoice-pdf',
      env: ALLOW_BILLING,
      redis: r,
    });
    const rec = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'generate-recurring',
      env: ALLOW_BILLING,
      redis: r,
    });
    expect(pdf).toEqual({ allowed: true });
    expect(rec).toEqual({ allowed: false, reason: 'job_not_allowed' });
  });

  it('sin plan en Redis (vacío o borrado): deniega', async () => {
    const d = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'invoice-pdf',
      env: ALLOW_BILLING,
      redis: reader({}),
    });
    expect(d).toEqual({ allowed: false, reason: 'plan_missing_or_changed' });
  });

  it('plan distinto (otra allowlist): deniega', async () => {
    const d = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'invoice-pdf',
      env: ALLOW_BILLING,
      redis: reader({
        [RECOVERY_PLAN_KEY]: recoveryPlanStamp(parseRecoveryWorkerPlan(ALLOW_NONE))!,
      }),
    });
    expect(d).toEqual({ allowed: false, reason: 'plan_missing_or_changed' });
  });

  it('Redis caído: deniega (fail-closed)', async () => {
    const d = await gateRecoveryJob({
      queueName: 'billing',
      jobName: 'invoice-pdf',
      env: ALLOW_BILLING,
      redis: reader({}, true),
    });
    expect(d).toEqual({ allowed: false, reason: 'redis_unavailable' });
  });
});

describe('gatedProcessor', () => {
  function fakeJob(name: string, queueMoved = jest.fn(async () => undefined)) {
    return { id: 'j1', name, moveToDelayed: queueMoved } as unknown as Job & {
      moveToDelayed: jest.Mock;
    };
  }

  it('deniega: NO ejecuta el procesador, aplaza sin consumir intentos y lanza DelayedError', async () => {
    const processor = jest.fn(async () => 'ejecutado');
    const job = fakeJob('daily');
    const wrapped = gatedProcessor('dunning', processor, {
      env: ALLOW_BILLING,
      redis: reader({ [RECOVERY_PLAN_KEY]: stampBilling }),
    });
    const before = Date.now();
    await expect(wrapped(job, 'tok')).rejects.toBeInstanceOf(DelayedError);
    expect(processor).not.toHaveBeenCalled();
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [ts, token] = (job.moveToDelayed as jest.Mock).mock.calls[0] as [number, string];
    expect(token).toBe('tok');
    expect(ts).toBeGreaterThanOrEqual(before + RECOVERY_BLOCKED_DELAY_MS - 1000);
  });

  it('permite: ejecuta el procesador y devuelve su resultado', async () => {
    const processor = jest.fn(async () => 'ok');
    const job = fakeJob('invoice-pdf');
    const wrapped = gatedProcessor('billing', processor, {
      env: ALLOW_BILLING,
      redis: reader({ [RECOVERY_PLAN_KEY]: stampBilling }),
    });
    await expect(wrapped(job, 'tok')).resolves.toBe('ok');
    expect(processor).toHaveBeenCalledTimes(1);
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });

  it('si no puede aplazar (Redis caído al mover) lanza error y NO ejecuta', async () => {
    const processor = jest.fn(async () => 'ejecutado');
    const job = fakeJob(
      'daily',
      jest.fn(async () => {
        throw new Error('sin conexión');
      }),
    );
    const wrapped = gatedProcessor('dunning', processor, { env: ALLOW_BILLING, redis: reader({}) });
    await expect(wrapped(job, 'tok')).rejects.toThrow(/no se pudo aplazar/);
    expect(processor).not.toHaveBeenCalled();
  });
});
