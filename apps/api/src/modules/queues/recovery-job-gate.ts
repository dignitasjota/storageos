import { BullModule } from '@nestjs/bullmq';
import { Worker, DelayedError, type Job, type Processor, type WorkerOptions } from 'bullmq';
import IORedis from 'ioredis';

import {
  RECOVERY_BLOCKED_DELAY_MS,
  parseRecoveryWorkerPlan,
  recoveryAllowsBillingJob,
} from '../../config/recovery-worker';

import {
  RECOVERY_PLAN_KEY,
  recoveryPlanStamp,
  redisConnectionFromEnv,
} from './recovery-queue-control';

/**
 * Puerta de EJECUCIÓN del modo recuperación (fail-closed, preventiva).
 *
 * Antes de que cualquier procesador de BullMQ se ejecute, lee en Redis, en ese
 * mismo instante, el plan de recuperación (`recovery:plan`). Si falta, no
 * coincide, la cola o el trabajo no están autorizados, o Redis no responde, el
 * trabajo NO se ejecuta: se mueve de nuevo a diferido con `moveToDelayed`
 * (6 h, sin consumir intentos) y se lanza `DelayedError`.
 *
 * Se interpone en la clase `Worker` que usa `@nestjs/bullmq` para TODOS los
 * `@Processor` (`BullModule.workerClass`), así no hay que tocar cada procesador.
 * Las pausas de colas siguen siendo la primera barrera; esta puerta es la
 * segunda y la que decide la ejecución aunque las pausas desaparezcan.
 */

/** Lectura mínima de Redis que necesita la puerta (inyectable en tests). */
export interface RecoveryPlanReader {
  get(key: string): Promise<string | null>;
}

export type GateDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | 'plan_invalid'
        | 'queue_not_allowed'
        | 'job_not_allowed'
        | 'plan_missing_or_changed'
        | 'redis_unavailable';
    };

/**
 * Decide si un trabajo de `queueName`/`jobName` puede ejecutarse AHORA.
 * En modo normal siempre permite y no lee Redis.
 */
export async function gateRecoveryJob(input: {
  queueName: string;
  jobName: string;
  env: NodeJS.ProcessEnv;
  redis: RecoveryPlanReader;
}): Promise<GateDecision> {
  const plan = parseRecoveryWorkerPlan(input.env);
  if (!plan.active) return { allowed: true };
  if (!plan.valid) return { allowed: false, reason: 'plan_invalid' };
  if (!plan.allowedQueues.has(input.queueName as never)) {
    return { allowed: false, reason: 'queue_not_allowed' };
  }
  if (input.queueName === 'billing' && !recoveryAllowsBillingJob(plan, input.jobName)) {
    return { allowed: false, reason: 'job_not_allowed' };
  }
  const expected = recoveryPlanStamp(plan);
  let stored: string | null;
  try {
    stored = await input.redis.get(RECOVERY_PLAN_KEY);
  } catch {
    return { allowed: false, reason: 'redis_unavailable' };
  }
  if (stored === null || stored !== expected) {
    return { allowed: false, reason: 'plan_missing_or_changed' };
  }
  return { allowed: true };
}

/**
 * Aplaza un trabajo que la puerta no deja ejecutar: vuelve a diferido sin
 * consumir intentos y corta el procesamiento con `DelayedError`. Si ni siquiera
 * puede aplazarse (Redis caído), lanza un error: BullMQ lo tratará como fallo
 * y, en cualquier caso, el procesador NO se ha ejecutado.
 */
export async function deferBlockedJob(job: Job, token: string | undefined): Promise<never> {
  try {
    await job.moveToDelayed(Date.now() + RECOVERY_BLOCKED_DELAY_MS, token);
  } catch (err) {
    throw new Error(
      `[recovery] trabajo ${job.id ?? '?'} bloqueado y no se pudo aplazar: ${(err as Error).message}`,
    );
  }
  throw new DelayedError();
}

/** Envuelve el procesador de una cola con la puerta de ejecución. */
export function gatedProcessor<T = unknown>(
  queueName: string,
  processor: Processor<T, unknown, string>,
  deps: { env: NodeJS.ProcessEnv; redis: RecoveryPlanReader; log?: (msg: string) => void },
): Processor<T, unknown, string> {
  return async (job, token) => {
    const decision = await gateRecoveryJob({
      queueName,
      jobName: job.name,
      env: deps.env,
      redis: deps.redis,
    });
    if (decision.allowed) return processor(job, token);
    deps.log?.(
      `[recovery] trabajo ${job.id ?? '?'} de ${queueName}/${job.name} NO ejecutado (${decision.reason}); aplazado 6 h`,
    );
    return deferBlockedJob(job, token);
  };
}

/** Estado de la puerta instalada en este proceso (una sola vez). */
let installed: { env: NodeJS.ProcessEnv; redis: IORedis; log: (msg: string) => void } | null = null;

/**
 * Subclase de `Worker` que pasa cada procesador por la puerta. Solo se usa
 * cuando `installRecoveryWorkerGate` lo instala (modo recuperación activo).
 */
export class RecoveryGatedWorker extends Worker {
  constructor(name: string, processor?: Processor | string, opts?: WorkerOptions) {
    // Fail-closed: un procesador sin puerta instalada nunca se ejecuta.
    if (!installed) throw new Error('[recovery] puerta de ejecución no instalada');
    if (typeof processor !== 'function') {
      throw new Error('[recovery] los procesadores por ruta no están permitidos en recuperación');
    }
    super(name, gatedProcessor(name, processor as Processor, installed), opts);
  }
}

/**
 * Instala la puerta en el proceso. Debe llamarse ANTES de crear la aplicación
 * Nest (los `Worker` se crean al arrancar sus módulos). En modo normal no hace
 * nada y no cambia la clase de los workers.
 */
export function installRecoveryWorkerGate(
  env: NodeJS.ProcessEnv = process.env,
  log: (msg: string) => void = (msg) => process.stdout.write(`${msg}\n`),
): IORedis | null {
  if (!parseRecoveryWorkerPlan(env).active) return null;
  // Sin cola offline: si Redis no responde, los comandos fallan al momento y el
  // trabajo se deniega (no se espera a que vuelva).
  const conn = redisConnectionFromEnv(env) as {
    host: string;
    port: number;
    db: number;
    password?: string;
  };
  const redis = new IORedis({
    host: conn.host,
    port: conn.port,
    db: conn.db,
    ...(conn.password ? { password: conn.password } : {}),
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  redis.on('error', (err) => log(`[recovery] Redis (puerta): ${err.message}`));
  installed = { env, redis, log };
  BullModule.workerClass = RecoveryGatedWorker as never;
  return redis;
}

/** Solo tests: desinstala la puerta. */
export async function uninstallRecoveryWorkerGateForTests(): Promise<void> {
  if (installed) {
    await installed.redis.quit().catch(() => undefined);
  }
  installed = null;
}
