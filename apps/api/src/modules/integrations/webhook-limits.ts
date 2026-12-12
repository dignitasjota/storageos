/** Intentos por envío: al momento y a 1, 2, 4 y 8 minutos del anterior (unos 15 en total). */
export const WEBHOOK_MAX_ATTEMPTS = 5;

export const WEBHOOK_JOB_OPTIONS = {
  attempts: WEBHOOK_MAX_ATTEMPTS,
  backoff: { type: 'exponential' as const, delay: 60_000 },
};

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
