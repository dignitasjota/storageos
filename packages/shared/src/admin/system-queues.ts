/**
 * Colas y tareas programadas («Sistema y colas» del panel admin).
 */

/** «Reintentar» en bloque solo relanza lo que ha fallado en estas horas. */
export const BULK_RETRY_WINDOW_HOURS = 24;

/**
 * Un correo, recordatorio o cobro automático que lleva más de estas horas en la
 * cola (contando desde que tocaba) caduca: el procesador lo descarta y lo deja
 * anotado.
 */
export const JOB_EXPIRY_HOURS = 48;

export interface AdminQueueInfo {
  label: string;
  /** Tipos de trabajo que caducan (`'*'` = todos). Vacío: se ejecutan siempre. */
  expiring: readonly string[];
  /** Algunas colas borran el trabajo al fallar: aquí siempre salen a 0. */
  keepsFailed: boolean;
}

const info = (
  label: string,
  expiring: readonly string[] = [],
  keepsFailed = true,
): AdminQueueInfo => ({ label, expiring, keepsFailed });

export const ADMIN_QUEUE_INFO: Record<string, AdminQueueInfo> = {
  billing: info('Facturación recurrente y PDF'),
  dunning: info('Recordatorios de impago', ['execute-action']),
  payments: info('Cobros automáticos', ['auto-charge']),
  verifactu: info('Envíos a Hacienda (Veri*Factu)'),
  email: info('Correos de la plataforma', ['*']),
  communications: info('Mensajes a inquilinos', ['dispatch']),
  automations: info('Automatizaciones', ['run']),
  reports: info('Informes y exportaciones'),
  webhooks: info('Webhooks salientes'),
  // Telegram descarta por su cuenta lo de más de 6 horas.
  telegram: info('Avisos por Telegram'),
  seo: info('SEO: Search Console y Analytics', [], false),
  'seo-sistrix': info('SEO: SISTRIX', [], false),
  'seo-crawl': info('SEO: rastreo de webs', [], false),
  'seo-pagespeed': info('SEO: PageSpeed', [], false),
};

export function adminQueueLabel(name: string): string {
  return ADMIN_QUEUE_INFO[name]?.label ?? name;
}

export function isExpiringJob(queue: string, jobName: string): boolean {
  const list = ADMIN_QUEUE_INFO[queue]?.expiring ?? [];
  return list.includes('*') || list.includes(jobName);
}

/**
 * ¿Ha caducado? La edad cuenta desde que tocaba ejecutarlo (creación más el
 * retraso con el que se programó), no desde que se creó.
 */
export function isJobExpired(
  queue: string,
  job: { name: string; timestamp?: number; delay?: number },
  now = Date.now(),
): boolean {
  if (!job.timestamp || !isExpiringJob(queue, job.name)) return false;
  return now - (job.timestamp + (job.delay ?? 0)) > JOB_EXPIRY_HOURS * 3_600_000;
}

/** Texto que queda anotado en lo que se descarta. */
export const JOB_EXPIRED_REASON = `Caducado: llevaba más de ${JOB_EXPIRY_HOURS} horas en la cola y no se ha ejecutado`;

export interface AdminQueueStatusDto {
  name: string;
  label: string;
  paused: boolean;
  /** Desde cuándo y quién la pausó (si se pausó desde el panel). */
  pausedAt: string | null;
  pausedBy: string | null;
  /** Las que fallan se borran: «Fallidos» siempre es 0. */
  keepsFailed: boolean;
  counts: {
    /** Incluye lo retenido por una pausa. */
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
    /** Solo los que se conservan (los 1.000 últimos, 7 días). */
    completed: number;
  };
  /** Últimos fallidos (máx. 10). */
  recentFailed: AdminFailedJobSummaryDto[];
}

export interface AdminFailedJobSummaryDto {
  id: string;
  name: string;
  failedReason: string | null;
  attemptsMade: number;
  /** Cuándo falló. */
  failedAt: string | null;
  /** Si se reintenta, se descarta sin ejecutarse. */
  expired: boolean;
}

/** Qué relanzaría «Reintentar» en una cola. */
export interface AdminRetryPreviewDto {
  total: number;
  /** Los que se relanzarían: fallaron dentro del plazo y no han caducado. */
  eligible: number;
  /** Fallaron antes del plazo: no se tocan. */
  older: number;
  /** Dentro del plazo pero caducados: no se tocan. */
  expired: number;
  oldestEligibleAt: string | null;
  newestEligibleAt: string | null;
  windowHours: number;
  expiryHours: number | null;
}

export interface AdminRetryResultDto {
  retried: number;
  older: number;
  expired: number;
}
