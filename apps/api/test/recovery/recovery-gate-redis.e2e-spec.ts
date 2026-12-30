import { Queue, type Job } from 'bullmq';
import IORedis from 'ioredis';

import {
  recoveryWorkerReady,
  resetRecoveryRestrictionsForTests,
} from '../../src/common/recovery/recovery-gate';
import { parseRecoveryWorkerPlan } from '../../src/config/recovery-worker';
import {
  RecoveryGatedWorker,
  installRecoveryWorkerGate,
  uninstallRecoveryWorkerGateForTests,
} from '../../src/modules/queues/recovery-job-gate';
import {
  RECOVERY_PLAN_KEY,
  applyRecoveryBeforeStart,
  applyRecoveryQueuePlan,
  recoveryPauseMarkerKey,
} from '../../src/modules/queues/recovery-queue-control';
import { RecoveryWatchdog } from '../../src/modules/queues/recovery-watchdog';

/**
 * Puerta de ejecución del modo recuperación con un Redis REAL y BullMQ real.
 *
 * Usa solo la base de datos RECOVERY_TEST_REDIS_DB (por defecto 13) y borra
 * únicamente el espacio de claves de BullMQ/recuperación de esa base. No usa
 * FLUSHALL ni FLUSHDB. Para correrla:
 *
 *   docker run -d --name storageos-recovery-test-redis -p 127.0.0.1:16379:6379 redis:7-alpine
 *   RECOVERY_TEST_REDIS_PORT=16379 npx jest --config test/jest-e2e.config.js test/recovery/recovery-gate-redis
 *
 * Escenarios: (1) arranque y ejecución autorizada; (a) plan borrado con trabajos
 * encolados; (b) Redis vacío con reconexión; (c) marcadores desaparecidos con el
 * worker vivo; (d) reinicio tras el borrado. En todos: cero ejecuciones no
 * autorizadas y ningún intento consumido.
 */

const HOST = process.env.RECOVERY_TEST_REDIS_HOST ?? '127.0.0.1';
const PORT = Number(process.env.RECOVERY_TEST_REDIS_PORT ?? 6379);
const DB = Number(process.env.RECOVERY_TEST_REDIS_DB ?? 13);
const connection = { host: HOST, port: PORT, db: DB };
const ENV = {
  REDIS_HOST: HOST,
  REDIS_PORT: String(PORT),
  REDIS_DB: String(DB),
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'billing',
} as NodeJS.ProcessEnv;
const QUIET = () => undefined;

const executed: string[] = [];
const processor = async (job: Job): Promise<string> => {
  executed.push(`${job.queueName}/${job.name}/${job.id}`);
  return 'ok';
};
const workers: RecoveryGatedWorker[] = [];
const queues = new Map<string, Queue>();
const report: string[] = [];

function queueOf(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection });
    queues.set(name, q);
  }
  return q;
}

async function scanDel(redis: IORedis, pattern: string): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** Limpia SOLO el espacio de claves de prueba de esta base (sin FLUSHDB). */
async function cleanNamespace(): Promise<void> {
  const redis = new IORedis({ host: HOST, port: PORT, db: DB });
  try {
    for (const pattern of ['bull:*', 'recovery:*', 'workers:*']) await scanDel(redis, pattern);
  } finally {
    await redis.quit();
  }
}

async function startWorker(name: string): Promise<void> {
  workers.push(new RecoveryGatedWorker(name, processor, { connection }));
}

async function stateOf(queue: string, id: string): Promise<string> {
  const job = await queueOf(queue).getJob(id);
  return job ? String(await job.getState()) : 'missing';
}

async function attemptsMade(queue: string, id: string): Promise<number> {
  const job = await queueOf(queue).getJob(id);
  return job?.attemptsMade ?? -1;
}

async function waitFor(check: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout esperando la condición');
}

async function redisHandle(): Promise<IORedis> {
  return new IORedis({ host: HOST, port: PORT, db: DB, enableOfflineQueue: false });
}

describe('puerta de ejecución del modo recuperación con Redis real', () => {
  let redis: IORedis;
  let watchdog: RecoveryWatchdog;
  const savedEnv = { ...process.env };
  const plan = () => parseRecoveryWorkerPlan(ENV);
  const verify = () => watchdog.tick();

  beforeAll(async () => {
    process.env = { ...process.env, ...ENV };
    await cleanNamespace();
    redis = await redisHandle();
    installRecoveryWorkerGate(ENV, QUIET);
    watchdog = new RecoveryWatchdog({
      env: ENV,
      reader: redis,
      apply: () => applyRecoveryQueuePlan(connection, plan()),
      log: QUIET,
    });
  });

  afterAll(async () => {
    for (const w of workers) await w.close().catch(QUIET);
    for (const q of queues.values()) await q.close().catch(QUIET);
    await cleanNamespace();
    await redis.quit().catch(QUIET);
    await uninstallRecoveryWorkerGateForTests();
    process.env = savedEnv;
    resetRecoveryRestrictionsForTests();
    process.stdout.write(`[puerta] resultados:\n  ${report.join('\n  ')}\n`);
  });

  it('1. arranque: solo se ejecuta lo autorizado, el resto queda diferido sin intentos', async () => {
    await applyRecoveryBeforeStart(ENV, { attempts: 1, delayMs: 0, log: QUIET });
    await queueOf('dunning').add('daily', { n: 1 }, { jobId: 'd1' });
    await queueOf('billing').add('generate-recurring', { n: 1 }, { jobId: 'g1' });
    await queueOf('billing').add('invoice-pdf', { n: 1 }, { jobId: 'p1' });
    await startWorker('dunning');
    await startWorker('billing');
    await waitFor(async () => executed.includes('billing/invoice-pdf/p1'));
    expect(executed.some((e) => e.startsWith('dunning/'))).toBe(false);
    expect(executed.some((e) => e.includes('generate-recurring'))).toBe(false);
    expect(await stateOf('billing', 'g1')).toBe('delayed');
    expect(await attemptsMade('billing', 'g1')).toBe(0);
    report.push(
      '1 arranque: invoice-pdf ejecutado; generate-recurring diferido (attemptsMade=0); dunning sin ejecutar',
    );
  });

  it('(a) borrar la clave del plan con trabajos encolados: ninguno se ejecuta; tras reaplicar, sí', async () => {
    await redis.del(RECOVERY_PLAN_KEY);
    await queueOf('billing').add('invoice-pdf', { n: 2 }, { jobId: 'p2' });
    await waitFor(async () => (await stateOf('billing', 'p2')) === 'delayed');
    expect(executed).not.toContain('billing/invoice-pdf/p2');
    expect(await attemptsMade('billing', 'p2')).toBe(0);
    expect(await verify()).toBe(true);
    expect(recoveryWorkerReady(ENV)).toBe(true);
    await (await queueOf('billing').getJob('p2'))!.promote();
    await waitFor(async () => executed.includes('billing/invoice-pdf/p2'));
    report.push('(a) plan borrado: p2 diferido sin intentos; tras vigilancia y promote, ejecutado');
  });

  it('(b) Redis vacío (workers:*, bull:*:meta, recovery:*) con el worker vivo: no hay ejecuciones no autorizadas', async () => {
    const before = executed.length;
    await scanDel(redis, 'workers:*');
    await scanDel(redis, 'bull:*:meta');
    await scanDel(redis, 'recovery:*');
    await queueOf('dunning').add('daily', { n: 2 }, { jobId: 'd2' });
    await queueOf('billing').add('invoice-pdf', { n: 3 }, { jobId: 'p3' });
    await waitFor(async () => (await stateOf('billing', 'p3')) === 'delayed');
    await waitFor(async () => (await stateOf('dunning', 'd2')) === 'delayed');
    expect(executed.length).toBe(before);
    expect(await attemptsMade('dunning', 'd2')).toBe(0);
    expect(await attemptsMade('billing', 'p3')).toBe(0);
    expect(await verify()).toBe(true);
    await (await queueOf('billing').getJob('p3'))!.promote();
    await waitFor(async () => executed.includes('billing/invoice-pdf/p3'));
    expect(executed.filter((e) => e.startsWith('dunning/'))).toEqual([]);
    report.push(
      '(b) Redis vacío: ningún dunning ni PDF ejecutado sin plan; tras reaplicar, solo el PDF',
    );
  });

  it('(c) desaparecen los marcadores con el worker vivo: las colas siguen pausadas y nada no autorizado se ejecuta', async () => {
    expect(await verify()).toBe(true);
    await scanDel(redis, 'recovery:paused-by-us:*');
    await queueOf('dunning').add('daily', { n: 3 }, { jobId: 'd3' });
    await new Promise((r) => setTimeout(r, 800));
    expect(executed.filter((e) => e.startsWith('dunning/'))).toEqual([]);
    expect(await verify()).toBe(true);
    // Sin marcador no se reclama la pausa: queda pausada (fail-safe) y no se repone el marcador.
    expect(await redis.hget('bull:dunning:meta', 'paused')).toBe('1');
    expect(await redis.exists(recoveryPauseMarkerKey('dunning' as never))).toBe(0);
    report.push(
      '(c) marcadores borrados: colas siguen pausadas; dunning nunca ejecutado; marcador no reclamado (fail-safe)',
    );
  });

  it('(d) reinicio tras el borrado: las pausas y el plan se restauran antes de crear los workers', async () => {
    for (const w of workers.splice(0)) await w.close();
    await scanDel(redis, 'bull:*:meta');
    await scanDel(redis, 'recovery:*');
    await applyRecoveryBeforeStart(ENV, { attempts: 1, delayMs: 0, log: QUIET });
    expect(await redis.get(RECOVERY_PLAN_KEY)).not.toBeNull();
    expect(await redis.hget('bull:dunning:meta', 'paused')).toBe('1');
    await startWorker('dunning');
    await startWorker('billing');
    await queueOf('dunning').add('daily', { n: 4 }, { jobId: 'd4' });
    await queueOf('billing').add('invoice-pdf', { n: 4 }, { jobId: 'p4' });
    await waitFor(async () => executed.includes('billing/invoice-pdf/p4'));
    await new Promise((r) => setTimeout(r, 500));
    expect(executed.filter((e) => e.startsWith('dunning/'))).toEqual([]);
    expect(executed.some((e) => e.includes('generate-recurring'))).toBe(false);
    report.push('(d) reinicio: pausas y plan restaurados antes de consumir; solo el PDF');
  });

  it('en todo el recorrido: ningún trabajo no autorizado se ejecutó', () => {
    expect(executed.filter((e) => !e.startsWith('billing/invoice-pdf/'))).toEqual([]);
    expect(plan()).toMatchObject({ active: true, valid: true });
  });
});
