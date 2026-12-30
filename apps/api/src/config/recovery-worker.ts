/**
 * Modo recuperación controlada del worker (`RECOVERY_WORKER_MODE`).
 *
 * Semántica (fail-safe, decisión aprobada por el dueño):
 *  - `RECOVERY_WORKER_MODE` ausente, vacío o `false` → modo normal. La lista
 *    de colas se IGNORA y no se pausa nada.
 *  - `RECOVERY_WORKER_MODE=true` → modo recuperación. Entonces:
 *      · `RECOVERY_QUEUE_ALLOWLIST=none` → ningún trabajo autorizado.
 *      · `RECOVERY_QUEUE_ALLOWLIST=billing` (o lista separada por comas de
 *        colas conocidas) → solo trabajos autorizados de esas colas. Dentro de
 *        `billing` solo se autoriza la generación de PDF de facturas.
 *      · Lista ausente, vacía, mal escrita o con una cola desconocida →
 *        plan INVÁLIDO: el worker no procesa ningún trabajo.
 *  - Cualquier valor de `RECOVERY_WORKER_MODE` distinto de `true`/`false`
 *    (p. ej. `yes`, `TRUE`) cuenta como modo recuperación INVÁLIDO. Nunca
 *    deja nada activo por error.
 *
 * Es independiente de `DISABLE_SCHEDULED_TASKS` (crons) y de
 * `RECOVERY_READ_ONLY` (HTTP). Este fichero no tiene dependencias de Nest ni
 * de BullMQ para que el worker lo pueda cargar antes de crear la aplicación.
 */

/** Todas las colas BullMQ que consume el worker (14). Fuente: `queues/queue-names.ts`. */
export const WORKER_QUEUES = [
  'billing',
  'dunning',
  'payments',
  'verifactu',
  'email',
  'communications',
  'automations',
  'reports',
  'webhooks',
  'seo',
  'seo-sistrix',
  'seo-crawl',
  'seo-pagespeed',
  'telegram',
] as const;

export type WorkerQueueName = (typeof WORKER_QUEUES)[number];

/**
 * Nombres de trabajo autorizados dentro de la cola `billing` en recuperación.
 * Solo el PDF de una factura emitida (`JOB_BILLING_INVOICE_PDF`, valor
 * `invoice-pdf`). La facturación recurrente (`generate-recurring`) queda
 * bloqueada. Un test comprueba que este valor coincide con la constante del API.
 */
export const RECOVERY_BILLING_ALLOWED_JOBS: ReadonlySet<string> = new Set(['invoice-pdf']);

/**
 * Retardo con el que se aplaza un trabajo bloqueado (6 h). Largo a propósito:
 * no hay reintentos en bucle mientras dura el modo. Tras la recuperación,
 * `job.promote()` (o esperar a este plazo) lo devuelve a la cola.
 */
export const RECOVERY_BLOCKED_DELAY_MS = 6 * 60 * 60 * 1000;

export type RecoveryPlan =
  | { active: false }
  | { active: true; valid: true; allowedQueues: ReadonlySet<WorkerQueueName> }
  | { active: true; valid: false; reason: string };

export function isWorkerQueue(name: string): name is WorkerQueueName {
  return (WORKER_QUEUES as readonly string[]).includes(name);
}

export function parseRecoveryWorkerPlan(env: NodeJS.ProcessEnv = process.env): RecoveryPlan {
  const mode = env.RECOVERY_WORKER_MODE;
  if (mode === undefined || mode === '' || mode === 'false') return { active: false };
  if (mode !== 'true') {
    return {
      active: true,
      valid: false,
      reason: `RECOVERY_WORKER_MODE tiene un valor no válido («${mode}»): use true o false`,
    };
  }

  const list = env.RECOVERY_QUEUE_ALLOWLIST;
  if (list === undefined || list.trim() === '') {
    return {
      active: true,
      valid: false,
      reason: 'RECOVERY_QUEUE_ALLOWLIST ausente o vacía: use none o una lista de colas',
    };
  }

  const value = list.trim();
  if (value === 'none') {
    return { active: true, valid: true, allowedQueues: new Set<WorkerQueueName>() };
  }

  const names = value.split(',').map((name) => name.trim());
  if (names.some((name) => name === '')) {
    return {
      active: true,
      valid: false,
      reason: `RECOVERY_QUEUE_ALLOWLIST contiene elementos vacíos («${list}»)`,
    };
  }
  const unknown = names.find((name) => !isWorkerQueue(name));
  if (unknown !== undefined) {
    return {
      active: true,
      valid: false,
      reason: `RECOVERY_QUEUE_ALLOWLIST contiene una cola desconocida («${unknown}»)`,
    };
  }
  return {
    active: true,
    valid: true,
    allowedQueues: new Set(names as WorkerQueueName[]),
  };
}

/** Si el trabajo `jobName` de la cola `billing` puede ejecutarse con el plan. */
export function recoveryAllowsBillingJob(plan: RecoveryPlan, jobName: string): boolean {
  if (!plan.active) return true;
  if (!plan.valid) return false;
  return plan.allowedQueues.has('billing') && RECOVERY_BILLING_ALLOWED_JOBS.has(jobName);
}
