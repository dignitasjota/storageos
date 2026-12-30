import {
  resetRecoveryRestrictionsForTests,
  markRecoveryRestrictionsApplied,
} from '../../../common/recovery/recovery-gate';
import {
  WORKERS_HEARTBEAT_KEY,
  WORKERS_HEARTBEAT_TTL_SECONDS,
  WORKERS_READY_KEY,
  WorkersHeartbeatCron,
} from '../workers-heartbeat.cron';

const ORIGINAL = { ...process.env };

function fakeQueue(setImpl?: (...a: unknown[]) => Promise<unknown>) {
  const client = {
    set: jest.fn(setImpl ?? (async () => 'OK')),
    del: jest.fn(async () => 1),
    lpush: jest.fn(async () => 1),
    ltrim: jest.fn(async () => 'OK'),
    expire: jest.fn(async () => 1),
  };
  return { queue: { client: Promise.resolve(client) } as never, client };
}

describe('WorkersHeartbeatCron (sin @Cron)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetRecoveryRestrictionsForTests();
    process.env = {
      ...ORIGINAL,
      RECOVERY_WORKER_MODE: undefined,
      RECOVERY_QUEUE_ALLOWLIST: undefined,
    } as never;
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;
  });
  afterEach(() => {
    jest.useRealTimers();
    process.env = { ...ORIGINAL };
  });

  it('primer latido inmediato al arrancar y luego cada minuto', async () => {
    const { queue, client } = fakeQueue();
    const cron = new WorkersHeartbeatCron(queue);
    await cron.onApplicationBootstrap();
    expect(client.set).toHaveBeenCalledWith(
      WORKERS_HEARTBEAT_KEY,
      expect.any(String),
      'EX',
      WORKERS_HEARTBEAT_TTL_SECONDS,
    );
    expect(client.set).toHaveBeenCalledTimes(2); // heartbeat + ready (modo normal)
    await jest.advanceTimersByTimeAsync(60_000);
    expect(client.set.mock.calls.filter((c) => c[0] === WORKERS_HEARTBEAT_KEY)).toHaveLength(2);
    cron.onModuleDestroy();
  });

  it('limpia el temporizador al apagar: no hay más latidos', async () => {
    const { queue, client } = fakeQueue();
    const cron = new WorkersHeartbeatCron(queue);
    await cron.onApplicationBootstrap();
    cron.onModuleDestroy();
    const before = client.set.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(client.set.mock.calls.length).toBe(before);
  });

  it('no se solapa: un latido en curso hace que el siguiente se salte', async () => {
    let release!: () => void;
    const pending = new Promise((resolve) => (release = () => resolve('OK')));
    const { queue, client } = fakeQueue(() => pending);
    const cron = new WorkersHeartbeatCron(queue);
    const first = cron.beat();
    const second = cron.beat();
    await second;
    expect(client.set).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('un error de Redis se registra y no tumba el proceso', async () => {
    const { queue } = fakeQueue(async () => {
      throw new Error('ECONNREFUSED');
    });
    const cron = new WorkersHeartbeatCron(queue);
    await expect(cron.beat()).resolves.toBeUndefined();
    cron.onModuleDestroy();
  });

  it('en recuperación sin restricciones aplicadas borra la clave de readiness y no la escribe', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'none';
    const { queue, client } = fakeQueue();
    const cron = new WorkersHeartbeatCron(queue);
    await cron.beat();
    expect(client.del).toHaveBeenCalledWith(WORKERS_READY_KEY);
    expect(client.set.mock.calls.some((c) => c[0] === WORKERS_READY_KEY)).toBe(false);
    expect(client.set.mock.calls.some((c) => c[0] === WORKERS_HEARTBEAT_KEY)).toBe(true);
  });

  it('en recuperación con pausas aplicadas escribe la readiness', async () => {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'none';
    markRecoveryRestrictionsApplied();
    const { queue, client } = fakeQueue();
    const cron = new WorkersHeartbeatCron(queue);
    await cron.beat();
    expect(client.set.mock.calls.some((c) => c[0] === WORKERS_READY_KEY)).toBe(true);
  });
});
