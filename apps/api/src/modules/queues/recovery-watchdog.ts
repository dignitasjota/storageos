import IORedis from 'ioredis';

import {
  markRecoveryRestrictionsApplied,
  unmarkRecoveryRestrictionsApplied,
} from '../../common/recovery/recovery-gate';
import {
  WORKER_QUEUES,
  parseRecoveryWorkerPlan,
  type RecoveryPlan,
  type WorkerQueueName,
} from '../../config/recovery-worker';

import {
  RECOVERY_PLAN_KEY,
  applyRecoveryQueuePlan,
  recoveryPlanStamp,
  redisConnectionFromEnv,
} from './recovery-queue-control';

/**
 * Segunda capa: vigilancia periódica del estado de Redis del plan de
 * recuperación. La primera capa (la puerta de ejecución, `recovery-job-gate`)
 * ya impide ejecutar cualquier trabajo sin el plan; esta capa repara el estado
 * (pausas, marcadores, plan) y actualiza la readiness del worker.
 *
 * Por cada tick:
 *  - verifica en Redis: plan presente y exacto, colas no autorizadas pausadas
 *    (`bull:<cola>:meta` con `paused=1`) y sus marcadores presentes;
 *  - si algo falta, reaplica el plan completo (`applyRecoveryQueuePlan`);
 *  - si todo está bien (o se repara) marca la verificación como reciente;
 *  - si Redis no responde, retira la readiness: `workers:ready` deja de
 *    escribirse y la marca caduca en 30 s.
 */

export interface RecoveryStateReader {
  get(key: string): Promise<string | null>;
  hget(key: string, field: string): Promise<string | null>;
}

/** Devuelve los problemas detectados (lista vacía = todo correcto). */
export async function verifyRecoveryState(
  reader: RecoveryStateReader,
  plan: RecoveryPlan,
  queues: readonly WorkerQueueName[] = WORKER_QUEUES,
): Promise<string[]> {
  if (!plan.active) return [];
  const problems: string[] = [];
  if (!plan.valid) return ['plan_invalid'];
  const expected = recoveryPlanStamp(plan);
  const stored = await reader.get(RECOVERY_PLAN_KEY);
  if (stored !== expected) problems.push('plan_missing_or_changed');
  for (const queue of queues) {
    if (plan.allowedQueues.has(queue)) continue;
    // Solo la pausa importa para no ejecutar. Un marcador perdido NO se repone:
    // reclamarlo daría por propia una pausa que quizá no lo sea (contra la
    // regla de no reanudar pausas ajenas). La cola se queda pausada y, al salir
    // del modo, debe reanudarla una persona.
    const paused = (await reader.hget(`bull:${queue}:meta`, 'paused')) === '1';
    if (!paused) problems.push(`queue_not_paused:${queue}`);
  }
  return problems;
}

export class RecoveryWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(
    private readonly deps: {
      env: NodeJS.ProcessEnv;
      reader: RecoveryStateReader;
      /** Reaplica el plan completo (pausas + marcadores + plan). */
      apply: (plan: RecoveryPlan) => Promise<unknown>;
      log: (msg: string) => void;
      intervalMs?: number;
    },
  ) {}

  /** Un ciclo de verificación. Nunca lanza. Devuelve true si el estado es correcto. */
  async tick(): Promise<boolean> {
    if (this.busy) return true;
    this.busy = true;
    try {
      const plan = parseRecoveryWorkerPlan(this.deps.env);
      if (!plan.active) return true;
      const problems = await verifyRecoveryState(this.deps.reader, plan);
      if (problems.length > 0) {
        this.deps.log(
          `[recovery] vigilancia: estado incorrecto (${problems.join(', ')}); se reaplica el plan`,
        );
        await this.deps.apply(plan);
      }
      if (!plan.valid) {
        unmarkRecoveryRestrictionsApplied();
        return false;
      }
      markRecoveryRestrictionsApplied();
      return true;
    } catch (err) {
      unmarkRecoveryRestrictionsApplied();
      this.deps.log(
        `[recovery] vigilancia: Redis no responde o no se pudo reaplicar el plan: ${(err as Error).message}. El worker NO está listo.`,
      );
      return false;
    } finally {
      this.busy = false;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? 15_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** Arranca la vigilancia real con Redis (solo si hay plan de recuperación). */
export function startRecoveryWatchdog(
  env: NodeJS.ProcessEnv = process.env,
  log: (msg: string) => void = (msg) => process.stdout.write(`${msg}\n`),
): RecoveryWatchdog | null {
  if (!parseRecoveryWorkerPlan(env).active) return null;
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
  redis.on('error', (err) => log(`[recovery] vigilancia Redis: ${err.message}`));
  const watchdog = new RecoveryWatchdog({
    env,
    reader: redis,
    apply: (plan) => applyRecoveryQueuePlan(conn as never, plan),
    log,
  });
  watchdog.start();
  return watchdog;
}
