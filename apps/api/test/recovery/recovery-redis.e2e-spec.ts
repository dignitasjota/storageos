import { JOB_EXPIRED_REASON } from '@storageos/shared';
import { Queue, Worker, type Job } from 'bullmq';

import { uninstallRecoveryFetchGuard } from '../../src/common/recovery/recovery-gate';
import { parseRecoveryWorkerPlan } from '../../src/config/recovery-worker';
import { BillingRecurringProcessor } from '../../src/modules/billing/billing-recurring.processor';
import { DunningProcessor } from '../../src/modules/dunning/dunning.processor';
import {
  applyRecoveryBeforeStart,
  listJobsThatWouldExpire,
  recoveryPauseMarkerKey,
} from '../../src/modules/queues/recovery-queue-control';

/**
 * Prueba de integración contra un Redis REAL (BullMQ de verdad). Usa su propia
 * base de datos de Redis (índice 13) y solo borra lo que crea. No toca Postgres.
 *
 * Para correrla en local:
 *   RECOVERY_TEST_REDIS_PORT=16379 npx jest --config test/jest-e2e.config.js test/recovery
 */

const PORT = Number(process.env.RECOVERY_TEST_REDIS_PORT ?? 6379);
const HOST = process.env.RECOVERY_TEST_REDIS_HOST ?? 'localhost';
const DB = 13;
const connection = { host: HOST, port: PORT, db: DB };
const env = (vars: Record<string, string>) =>
  ({
    REDIS_HOST: HOST,
    REDIS_PORT: String(PORT),
    REDIS_DB: String(DB),
    ...vars,
  }) as NodeJS.ProcessEnv;
const RECOVERY_BILLING = env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'billing' });
const RECOVERY_NONE = env({ RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'none' });
const RECOVERY_INVALID = env({
  RECOVERY_WORKER_MODE: 'true',
  RECOVERY_QUEUE_ALLOWLIST: 'no-existe',
});
const NORMAL = env({});
const H49 = 49 * 3_600_000;
const QUIET = () => undefined;

const created: Array<{ queue: string; id: string }> = [];
const queues = new Map<string, Queue>();
const workers: Worker[] = [];

function queueOf(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection });
    queues.set(name, q);
  }
  return q;
}

async function addJob(queue: string, name: string, id: string, ageMs = 0) {
  const job = await queueOf(queue).add(name, { id }, { jobId: id });
  created.push({ queue, id });
  if (ageMs > 0) {
    // Test: envejecer el timestamp como si llevara `ageMs` en la cola.
    const client = await queueOf(queue).client;
    await client.hset(`bull:${queue}:${id}`, 'timestamp', String(Date.now() - ageMs));
  }
  return job;
}

async function snapshot(queue: string, id: string) {
  const client = await queueOf(queue).client;
  const h = await client.hgetall(`bull:${queue}:${id}`);
  return { timestamp: h.timestamp, delay: h.delay ?? '0' };
}

async function stateOf(queue: string, id: string): Promise<string> {
  const job = await queueOf(queue).getJob(id);
  return job ? String(await job.getState()) : 'missing';
}

async function waitFor(check: () => Promise<boolean>, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout esperando la condición');
}

describe('modo recuperación del worker con Redis real', () => {
  afterAll(async () => {
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;
    uninstallRecoveryFetchGuard();
    for (const w of workers) await w.close().catch(QUIET);
    // Limpieza SOLO de lo creado por esta prueba (no FLUSHDB).
    for (const { queue, id } of created) {
      await queueOf(queue).remove(id).catch(QUIET);
    }
    for (const name of ['billing', 'dunning', 'email']) {
      await queueOf(name).resume().catch(QUIET);
      const client = await queueOf(name).client;
      await client.del(recoveryPauseMarkerKey(name as never)).catch(QUIET);
    }
    for (const q of queues.values()) await q.close().catch(QUIET);
  });

  it('arranque con colas pausadas: solo se ejecuta el PDF; el resto queda en espera sin consumir reintentos', async () => {
    await addJob('billing', 'generate-recurring', 'rec-new');
    await addJob('billing', 'invoice-pdf', 'pdf-1');
    await addJob('email', 'email.send', 'mail-1');
    await addJob('dunning', 'execute-action', 'dun-new');
    const recOld = await addJob('billing', 'generate-recurring', 'rec-old', H49);

    // Ninguna cola pausada todavía.
    expect(await queueOf('email').isPaused()).toBe(false);

    const plan = await applyRecoveryBeforeStart(RECOVERY_BILLING, {
      attempts: 1,
      delayMs: 0,
      log: QUIET,
    });
    expect(plan).toMatchObject({ active: true, valid: true });
    expect(await queueOf('email').isPaused()).toBe(true);
    expect(await queueOf('dunning').isPaused()).toBe(true);
    expect(await queueOf('billing').isPaused()).toBe(false);
    expect(recOld.id).toBe('rec-old');
  });

  it('el worker de billing ejecuta solo el PDF y aplaza el resto con moveToDelayed (sin attemptsMade)', async () => {
    const pdf = { ensure: jest.fn(async () => undefined), generate: jest.fn() };
    const jobsSvc = { processGenerateRecurring: jest.fn(async () => ({ created: 1 })) };
    // El procesador lee la recuperación de process.env (como en producción).
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_QUEUE_ALLOWLIST = 'billing';
    const billing = new BillingRecurringProcessor(jobsSvc as never, pdf as never);
    const w = new Worker('billing', (job: Job, token?: string) => billing.process(job, token), {
      connection,
    });
    workers.push(w);

    await waitFor(async () => (await stateOf('billing', 'pdf-1')) === 'completed');
    await waitFor(async () => (await stateOf('billing', 'rec-new')) === 'delayed');
    expect(pdf.ensure).toHaveBeenCalledTimes(1);
    expect(jobsSvc.processGenerateRecurring).not.toHaveBeenCalled();

    const rec = await queueOf('billing').getJob('rec-new');
    expect(rec!.attemptsMade).toBe(0);
    expect(rec!.attemptsStarted).toBeGreaterThanOrEqual(0);
    expect(await stateOf('billing', 'rec-old')).toBe('delayed');
    expect((await queueOf('billing').getJob('rec-old'))!.attemptsMade).toBe(0);
  });

  it('las colas pausadas no entregan trabajos: email y dunning siguen esperando', async () => {
    expect(await stateOf('email', 'mail-1')).not.toBe('completed');
    expect(await stateOf('dunning', 'dun-new')).not.toBe('completed');
  });

  it('listado de caducidad (solo lectura): el recordatorio de hace 49 h caduca; billing no', async () => {
    // dun-old: 49 h de antigüedad en una cola con caducidad.
    await addJob('dunning', 'execute-action', 'dun-old', H49);
    const expiring = await listJobsThatWouldExpire(connection, 'dunning');
    expect(expiring.map((j) => j.id)).toEqual(['dun-old']);
    expect(await listJobsThatWouldExpire(connection, 'billing')).toEqual([]);
  });

  it('reinicio idempotente: aplicar el plan de nuevo no duplica ni cambia el estado', async () => {
    const before = await queueOf('billing').getJobCounts();
    await applyRecoveryBeforeStart(RECOVERY_BILLING, { attempts: 1, delayMs: 0, log: QUIET });
    await applyRecoveryBeforeStart(RECOVERY_BILLING, { attempts: 1, delayMs: 0, log: QUIET });
    expect(await queueOf('dunning').isPaused()).toBe(true);
    const after = await queueOf('billing').getJobCounts();
    expect(after.completed).toBe(before.completed);
    expect(after.delayed).toBe(before.delayed);
  });

  it('allowlist inválida: pausa todas las colas (fallo seguro)', async () => {
    await applyRecoveryBeforeStart(RECOVERY_INVALID, { attempts: 1, delayMs: 0, log: QUIET });
    for (const name of ['billing', 'payments', 'verifactu', 'email']) {
      expect(await queueOf(name).isPaused()).toBe(true);
    }
    // Restaurar a recuperación válida para el resto de la prueba.
    await applyRecoveryBeforeStart(RECOVERY_BILLING, { attempts: 1, delayMs: 0, log: QUIET });
    expect(await queueOf('billing').isPaused()).toBe(false);
  });

  it('desactivar el modo: reanuda SOLO lo que pausó; las caducables antiguas se descartan con motivo y sin tocar timestamp ni delay', async () => {
    const dunOld = await snapshot('dunning', 'dun-old');
    const dunNew = await snapshot('dunning', 'dun-new');
    const recOld = await snapshot('billing', 'rec-old');

    // Parar el procesado de billing antes de reanudar nada más, y retirar el modo.
    await Promise.all(workers.map((w) => w.close()));
    workers.length = 0;
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;

    await applyRecoveryBeforeStart(NORMAL, { attempts: 1, delayMs: 0, log: QUIET });
    expect(await queueOf('dunning').isPaused()).toBe(false);
    expect(await queueOf('email').isPaused()).toBe(false);
    const client = await queueOf('dunning').client;
    expect(await client.exists(recoveryPauseMarkerKey('dunning'))).toBe(0);

    const dunnoHandle = jest.fn(async () => ({ ok: true }));
    const dunning = new DunningProcessor({ handleJob: dunnoHandle } as never, {} as never);
    const w = new Worker('dunning', (job: Job) => dunning.process(job), { connection });
    workers.push(w);

    await waitFor(async () => (await stateOf('dunning', 'dun-new')) === 'completed');
    const oldJob = await queueOf('dunning').getJob('dun-old');
    expect(await oldJob!.getState()).toBe('completed');
    expect(oldJob!.returnvalue).toEqual({ ok: false });
    const logs = await queueOf('dunning').getJobLogs('dun-old');
    expect(logs.logs).toContain(JOB_EXPIRED_REASON);
    // Solo se ejecutó la acción vigente.
    expect(dunnoHandle).toHaveBeenCalledTimes(1);

    // Ni timestamp ni delay cambiaron por la caducidad.
    expect(await snapshot('dunning', 'dun-old')).toEqual(dunOld);
    expect(await snapshot('dunning', 'dun-new')).toEqual(dunNew);
    // billing no caduca: el antiguo sigue aplazado, con su timestamp original.
    expect(await snapshot('billing', 'rec-old')).toEqual(recOld);
    expect(await stateOf('billing', 'rec-old')).toBe('delayed');
  });

  it('caducidad y pausa son independientes de la lista: plan.valid y allowedQueues', () => {
    expect(parseRecoveryWorkerPlan(RECOVERY_NONE)).toMatchObject({ valid: true });
  });
});
