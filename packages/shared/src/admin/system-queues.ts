/**
 * Colas y tareas programadas («Sistema y colas» del panel admin).
 */
import { z } from 'zod';

/** «Reintentar» en bloque solo relanza lo que ha fallado en estas horas. */
export const BULK_RETRY_WINDOW_HOURS = 24;

/**
 * Un correo, recordatorio o cobro automático que lleva más de estas horas en la
 * cola (contando desde que tocaba) caduca: el procesador lo descarta y lo deja
 * anotado.
 */
export const JOB_EXPIRY_HOURS = 48;

/** Duración que se puede elegir para el modo mantenimiento, en minutos. */
export const MAINTENANCE_MINUTES = [15, 30, 60, 120] as const;
/** Como mucho: caduca solo, para que no se quede puesto. */
export const MAINTENANCE_MAX_MINUTES = 240;

export const StartMaintenanceSchema = z.object({
  minutes: z
    .number()
    .int()
    .min(5, 'Como mínimo 5 minutos')
    .max(MAINTENANCE_MAX_MINUTES, 'Como mucho 4 horas'),
  note: z.string().trim().max(200, 'Como mucho 200 caracteres').optional(),
});
export type StartMaintenanceInput = z.infer<typeof StartMaintenanceSchema>;

/** Los avisos del sistema callados mientras se despliega. */
export interface AdminSystemMaintenanceDto {
  active: boolean;
  startedAt: string | null;
  until: string | null;
  startedBy: string | null;
  note: string | null;
}

export interface AdminQueueInfo {
  label: string;
  /** Qué hace, en una frase. */
  description: string;
  /** Tipos de trabajo que caducan (`'*'` = todos). Vacío: se ejecutan siempre. */
  expiring: readonly string[];
  /** Algunas colas borran el trabajo al fallar: aquí siempre salen a 0. */
  keepsFailed: boolean;
}

const info = (
  label: string,
  description: string,
  expiring: readonly string[] = [],
  keepsFailed = true,
): AdminQueueInfo => ({ label, description, expiring, keepsFailed });

export const ADMIN_QUEUE_INFO: Record<string, AdminQueueInfo> = {
  billing: info('Facturación recurrente y PDF', 'Crea las facturas periódicas y genera sus PDF.'),
  dunning: info(
    'Recordatorios de impago',
    'Avisos, recargos y cortes de acceso por facturas vencidas.',
    ['execute-action'],
  ),
  payments: info(
    'Cobros automáticos',
    'Cobra con tarjeta o domiciliación al emitirse una factura.',
    ['auto-charge'],
  ),
  verifactu: info(
    'Envíos a Hacienda (Veri*Factu)',
    'Manda los registros de facturación a la AEAT.',
  ),
  email: info('Correos de la plataforma', 'Anuncios, avisos y correos que envía TrasterOS.', ['*']),
  communications: info(
    'Mensajes a inquilinos',
    'Correos y WhatsApp que cada negocio envía a sus inquilinos.',
    ['dispatch'],
  ),
  automations: info('Automatizaciones', 'Reglas «cuando pase esto, envía aquello».', ['run']),
  reports: info('Informes y exportaciones', 'Genera los informes en PDF o Excel.'),
  webhooks: info('Webhooks salientes', 'Avisa a los sistemas que conectan los negocios.'),
  // Telegram descarta por su cuenta lo de más de 6 horas.
  telegram: info('Avisos por Telegram', 'Avisos al equipo de cada negocio.'),
  seo: info('SEO: Search Console y Analytics', 'Descarga los datos de Google.', [], false),
  'seo-sistrix': info('SEO: SISTRIX', 'Descarga los datos de SISTRIX.', [], false),
  'seo-crawl': info('SEO: rastreo de webs', 'Recorre las webs buscando fallos.', [], false),
  'seo-pagespeed': info('SEO: PageSpeed', 'Mide la velocidad de las páginas.', [], false),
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
  /** Qué le pasa ahora (lo mismo de lo que avisa la vigilancia). */
  issues: string[];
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
