const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Espera antes de cada reintento. Con la entrega inicial son 7 intentos en unas
 * 24 horas: un servidor caído una noche no pierde ningún aviso.
 */
export const WEBHOOK_RETRY_DELAYS_MS = [
  MINUTE,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  6 * HOUR,
  15 * HOUR,
];
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1;

/** `attemptsMade` = intentos ya hechos (1 tras el primero). */
export function webhookRetryDelay(attemptsMade: number): number {
  const index = Math.min(Math.max(attemptsMade, 1), WEBHOOK_RETRY_DELAYS_MS.length) - 1;
  return WEBHOOK_RETRY_DELAYS_MS[index]!;
}

export const WEBHOOK_JOB_OPTIONS = {
  attempts: WEBHOOK_MAX_ATTEMPTS,
  backoff: { type: 'custom' as const },
};

/** Envíos a la vez en la cola (casi todo el tiempo es esperar la respuesta). */
export const WEBHOOK_CONCURRENCY = 10;

/**
 * Se pausa un webhook que lleva este tiempo sin una sola entrega correcta y con
 * al menos estos intentos fallidos. 23 h: un único aviso que agota sus
 * reintentos ya basta.
 */
export const PAUSE_AFTER_MS = 23 * HOUR;
export const PAUSE_MIN_FAILURES = 5;

/** Envíos que se relanzan de una vez con «Reintentar todos los fallidos». */
export const RETRY_ALL_BATCH = 500;

/** Prioridad máxima que se asigna (BullMQ admite hasta 2^21). */
export const MAX_JOB_PRIORITY = 1_000_000;

/** Webhooks activos que puede tener un negocio (cada uno multiplica los envíos). */
export const MAX_WEBHOOKS_PER_TENANT = 20;

/** Lo más reciente que se puede borrar: el negocio aún puede estar mirándolo. */
export const MIN_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 3650;

/** Un envío «pendiente» más de una hora sin trabajo en la cola está atascado. */
export const STUCK_AFTER_MS = 60 * 60_000;
/** Atascado más de un día: ya no se envía solo, queda fallido. */
export const STUCK_EXPIRES_AFTER_MS = 24 * 60 * 60_000;

/** Cuánto sigue firmando el secreto anterior tras renovarlo. */
export const PREVIOUS_SECRET_GRACE_MS = 24 * 60 * 60_000;
