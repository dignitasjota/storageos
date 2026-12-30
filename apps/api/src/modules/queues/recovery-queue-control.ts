import { isJobExpired } from '@storageos/shared';
import { Queue, type ConnectionOptions } from 'bullmq';

import {
  installRecoveryFetchGuard,
  markRecoveryRestrictionsApplied,
} from '../../common/recovery/recovery-gate';
import {
  WORKER_QUEUES,
  parseRecoveryWorkerPlan,
  type RecoveryPlan,
  type WorkerQueueName,
} from '../../config/recovery-worker';

/**
 * Pausas de colas para el modo recuperación del worker.
 *
 * Mecanismo: `queue.pause()` escribe un flag GLOBAL en Redis (la cola entera).
 * BullMQ no entrega trabajos de una cola pausada (`moveToActive` devuelve
 * nada mientras `meta.paused` está activo) y los trabajos nuevos quedan en la
 * lista `paused`, sin perderse. Por eso la pausa se aplica ANTES de crear la
 * aplicación Nest, cuando todavía no existe ningún `Worker`.
 *
 * Solo tocamos lo que NOSOTROS pausamos: al pausar escribimos un marcador
 * `recovery:paused-by-us:<cola>`. Al desactivar el modo solo reanudamos las
 * colas con marcador. Una cola que estuviera pausada por otro motivo (sin
 * marcador) nunca se reanuda.
 */

/** Clave de Redis que marca una pausa hecha por el modo recuperación. */
export function recoveryPauseMarkerKey(queue: WorkerQueueName): string {
  return `recovery:paused-by-us:${queue}`;
}

/**
 * Clave del PLAN aplicado: contiene la allowlist que las pausas y el gate de
 * ejecución (`recovery-job-gate.ts`) deben respetar. Se escribe SIEMPRE después
 * de aplicar las pausas. Si desaparece (Redis vacío, flush parcial), el gate
 * deniega cualquier trabajo hasta que el plan vuelva a escribirse.
 */
export const RECOVERY_PLAN_KEY = 'recovery:plan';

/**
 * Sello determinista del plan activo y válido (allowlist ordenada). `null` si
 * no hay plan de recuperación válido. Función pura: el gate y el escritor la
 * calculan igual.
 */
export function recoveryPlanStamp(plan: RecoveryPlan): string | null {
  if (!plan.active || !plan.valid) return null;
  return JSON.stringify({ v: 1, allowlist: [...plan.allowedQueues].sort() });
}

export interface QueueState {
  queue: WorkerQueueName;
  /** La cola está pausada ahora mismo en Redis (por cualquiera). */
  paused: boolean;
  /** Existe el marcador de pausa que dejó este modo recuperación. */
  ownMarker: boolean;
}

export interface PlannedQueueAction {
  queue: WorkerQueueName;
  /** Acción sobre la pausa de BullMQ. */
  action: 'pause' | 'resume' | 'keep';
  /** Escribir el marcador (solo si pausamos nosotros). */
  setMarker: boolean;
  /** Borrar el marcador (solo si lo reanudamos o ya no es nuestro). */
  clearMarker: boolean;
}

/**
 * Función pura: decide qué hacer con cada cola dado el plan y el estado de
 * Redis. Sin efectos, testeable sin Redis.
 */
export function planQueueActions(
  plan: RecoveryPlan,
  states: readonly QueueState[],
): PlannedQueueAction[] {
  return states.map((state): PlannedQueueAction => {
    const authorized = plan.active && plan.valid && plan.allowedQueues.has(state.queue);

    if (authorized) {
      // Cola autorizada: si la pausamos nosotros, la reanudamos. Nunca
      // reanudamos una pausa ajena.
      return {
        queue: state.queue,
        action: state.ownMarker && state.paused ? 'resume' : 'keep',
        setMarker: false,
        clearMarker: state.ownMarker,
      };
    }

    if (plan.active) {
      // Plan inválido o cola no autorizada: debe quedar pausada.
      if (state.paused) {
        // Ya pausada (por nosotros o por otro): la dejamos como está.
        return { queue: state.queue, action: 'keep', setMarker: false, clearMarker: false };
      }
      return { queue: state.queue, action: 'pause', setMarker: true, clearMarker: false };
    }

    // Modo normal: solo deshacemos nuestras pausas.
    if (state.ownMarker) {
      return {
        queue: state.queue,
        action: state.paused ? 'resume' : 'keep',
        setMarker: false,
        clearMarker: true,
      };
    }
    return { queue: state.queue, action: 'keep', setMarker: false, clearMarker: false };
  });
}

export interface AppliedQueuePlan {
  paused: WorkerQueueName[];
  resumed: WorkerQueueName[];
}

/**
 * Aplica el plan contra Redis. Lanza si Redis falla: el llamador debe parar
 * el arranque (fallo seguro).
 */
export async function applyRecoveryQueuePlan(
  connection: ConnectionOptions,
  plan: RecoveryPlan,
): Promise<AppliedQueuePlan> {
  const queues = WORKER_QUEUES.map((name) => new Queue(name, { connection }));
  try {
    const states: QueueState[] = [];
    for (const [index, queue] of queues.entries()) {
      const name = WORKER_QUEUES[index]!;
      const client = await queue.client;
      const ownMarker = (await client.exists(recoveryPauseMarkerKey(name))) === 1;
      const paused = await queue.isPaused();
      states.push({ queue: name, paused, ownMarker });
    }

    const actions = planQueueActions(plan, states);
    const result: AppliedQueuePlan = { paused: [], resumed: [] };
    for (const [index, action] of actions.entries()) {
      const queue = queues[index]!;
      const client = await queue.client;
      const key = recoveryPauseMarkerKey(action.queue);
      if (action.action === 'pause') {
        await queue.pause();
        result.paused.push(action.queue);
      } else if (action.action === 'resume') {
        await queue.resume();
        result.resumed.push(action.queue);
      }
      if (action.setMarker) await client.set(key, new Date().toISOString());
      if (action.clearMarker) await client.del(key);
    }
    // El plan se escribe al final: nunca antes de que las pausas estén aplicadas.
    const stamp = recoveryPlanStamp(plan);
    const client = await queues[0]!.client;
    if (stamp) await client.set(RECOVERY_PLAN_KEY, stamp);
    else await client.del(RECOVERY_PLAN_KEY);
    return result;
  } finally {
    await Promise.all(queues.map((queue) => queue.close()));
  }
}

/** Conexión Redis desde las variables del proceso (mismas que `QueuesModule`). */
export function redisConnectionFromEnv(env: NodeJS.ProcessEnv = process.env): ConnectionOptions {
  return {
    host: env.REDIS_HOST ?? 'localhost',
    port: Number(env.REDIS_PORT ?? 6379),
    ...(env.REDIS_PASSWORD ? { password: env.REDIS_PASSWORD } : {}),
    db: Number(env.REDIS_DB ?? 0),
  };
}

/**
 * Arranque del worker: aplica el plan antes de crear ningún `Worker`.
 * Reintenta ante fallos transitorios de Redis; si no lo consigue, lanza y el
 * proceso NO arranca (no procesa nada).
 */
export async function applyRecoveryBeforeStart(
  env: NodeJS.ProcessEnv = process.env,
  options: { attempts?: number; delayMs?: number; log?: (msg: string) => void } = {},
): Promise<RecoveryPlan> {
  const plan = parseRecoveryWorkerPlan(env);
  // Antes que nada: ninguna salida externa desde este proceso en recuperación.
  installRecoveryFetchGuard(env);
  const attempts = options.attempts ?? 5;
  const delayMs = options.delayMs ?? 2000;
  const log = options.log ?? ((msg: string) => process.stdout.write(`${msg}\n`));

  if (plan.active && !plan.valid) {
    log(`[recovery] configuración no válida: ${plan.reason}. Se pausan todas las colas.`);
  }

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const applied = await applyRecoveryQueuePlan(redisConnectionFromEnv(env), plan);
      if (plan.active) {
        log(
          `[recovery] modo recuperación ${plan.valid ? 'activo' : 'INVÁLIDO'}; pausadas: ` +
            `${applied.paused.join(', ') || '(ninguna)'}; reanudadas: ` +
            `${applied.resumed.join(', ') || '(ninguna)'}`,
        );
      } else if (applied.resumed.length > 0) {
        log(
          `[recovery] modo normal; reanudadas las colas que se pausaron en recuperación: ${applied.resumed.join(', ')}`,
        );
      }
      markRecoveryRestrictionsApplied();
      return plan;
    } catch (err) {
      lastError = err;
      log(
        `[recovery] intento ${attempt}/${attempts} de aplicar las pausas falló: ${(err as Error).message}`,
      );
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(
    `[recovery] no se pudieron aplicar las pausas de colas; el worker no arranca: ${(lastError as Error)?.message ?? 'error desconocido'}`,
  );
}

/** Un trabajo que caducaría al reanudarse su cola (solo lectura). */
export interface ExpiringJobReport {
  queue: WorkerQueueName;
  id: string | undefined;
  name: string;
  timestamp: number;
  delay: number;
  /** Desde cuándo tocaba ejecutarlo (timestamp + delay), en ISO. */
  dueAt: string;
}

/**
 * Lista los trabajos de una cola que caducarían al reanudarla. SOLO LECTURA: no
 * cambia timestamp, delay ni estado de ningún trabajo. Es el paso previo
 * obligatorio a reanudar una cola caducable (dunning, payments, email,
 * communications, automations). La regla es la de `isJobExpired` (48 h desde
 * timestamp + delay); las colas sin caducidad (billing, verifactu…) no salen.
 */
export async function listJobsThatWouldExpire(
  connection: ConnectionOptions,
  queueName: WorkerQueueName,
  now: number = Date.now(),
): Promise<ExpiringJobReport[]> {
  const queue = new Queue(queueName, { connection });
  try {
    const jobs = await queue.getJobs(['waiting', 'paused', 'delayed', 'prioritized'], 0, -1);
    return jobs
      .filter((job) =>
        isJobExpired(
          queueName,
          { name: job.name, timestamp: job.timestamp, delay: job.opts?.delay ?? 0 },
          now,
        ),
      )
      .map((job) => {
        const delay = job.opts?.delay ?? 0;
        return {
          queue: queueName,
          id: job.id,
          name: job.name,
          timestamp: job.timestamp,
          delay,
          dueAt: new Date(job.timestamp + delay).toISOString(),
        };
      });
  } finally {
    await queue.close();
  }
}
