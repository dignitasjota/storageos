import { z } from 'zod';

import { TenantFeatures } from '../features';

import {
  PLATFORM_BANNER_AUDIENCE_STATES,
  type PlatformBannerAudienceState,
  type PlatformBannerSource,
} from './banners';

/**
 * Comunicación del panel admin con los tenants: anuncios con historial,
 * segmentos, banners, plantillas de los correos automáticos y encuestas NPS.
 */

// ── Segmento de tenants ─────────────────────────────────────────────────────

export const TenantHealthLevelEnum = z.enum(['healthy', 'warm', 'at_risk', 'dormant']);

/**
 * Situación de cobro de un tenant: al día, en prueba, con un pago pendiente, en
 * solo lectura (prueba o plan gratuito terminados sin pagar) o suspendido.
 */
export const SEGMENT_BILLING_STATES = [
  'active',
  'trial',
  'past_due',
  'read_only',
  'suspended',
] as const;
export type SegmentBillingState = (typeof SEGMENT_BILLING_STATES)[number];
export const SEGMENT_BILLING_STATE_LABELS: Record<SegmentBillingState, string> = {
  active: 'Al día',
  trial: 'En prueba',
  past_due: 'Pago pendiente',
  read_only: 'Solo lectura',
  suspended: 'Suspendidos',
};

/** Forma de cobro de la suscripción (`tenant_subscriptions.billing_mode`). */
export const SEGMENT_BILLING_MODES = ['stripe', 'sepa', 'redsys', 'manual'] as const;
export type SegmentBillingMode = (typeof SEGMENT_BILLING_MODES)[number];
export const SEGMENT_BILLING_MODE_LABELS: Record<SegmentBillingMode, string> = {
  stripe: 'Tarjeta (Stripe)',
  sepa: 'Domiciliación SEPA',
  redsys: 'Tarjeta (Redsys)',
  manual: 'A mano',
};

/** A quién va un anuncio o una encuesta. Todos los filtros se combinan (AND). */
export const AnnouncementSegmentSchema = z.object({
  audience: z.enum(['active', 'trial', 'all']).default('active'),
  /** Tenants concretos: manda sobre el resto de filtros (nunca los dados de baja). */
  tenantIds: z.array(z.string().uuid()).max(500).optional(),
  tag: z.string().trim().min(1).max(40).optional(),
  /** Slugs de plan. */
  plans: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** Tienen contratado (y activo) alguno de estos extras (slug). */
  addons: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** No tienen contratado ninguno de estos extras (slug). */
  missingAddons: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** Nivel de salud. */
  health: z.array(TenantHealthLevelEnum).max(4).optional(),
  /** Nadie del equipo ha entrado en estos días o más. */
  inactiveDays: z.number().int().min(1).max(365).optional(),
  minFacilities: z.number().int().min(0).max(1000).optional(),
  maxFacilities: z.number().int().min(0).max(1000).optional(),
  /**
   * Incluir las cuentas exentas en un anuncio comercial (por defecto no: solo
   * reciben avisos de servicio). La cuenta de demostración nunca recibe nada.
   */
  includeExempt: z.boolean().optional(),
  /**
   * Situación de cobro (cualquiera de estas). «Suspendidos» añade los
   * suspendidos al público (si no, nunca entran salvo elegidos a mano) y «En
   * prueba» añade las cuentas en prueba aunque el estado sea «Activos»; sin
   * elegir «En prueba», las cuentas en prueba quedan fuera al elegir otra.
   */
  billingStates: z
    .array(z.enum(SEGMENT_BILLING_STATES))
    .max(SEGMENT_BILLING_STATES.length)
    .optional(),
  /** Forma de cobro de la suscripción (cualquiera de estas). */
  billingModes: z.array(z.enum(SEGMENT_BILLING_MODES)).max(4).optional(),
  /** Tienen alguna de estas funciones (por su plan, un extra, una prueba o un override). */
  features: z.array(z.enum(TenantFeatures)).max(TenantFeatures.length).optional(),
  /** No tienen ninguna de estas funciones, de ninguna forma (plan, extra, prueba u override). */
  missingFeatures: z.array(z.enum(TenantFeatures)).max(TenantFeatures.length).optional(),
});
export type AnnouncementSegment = z.infer<typeof AnnouncementSegmentSchema>;

/**
 * Por qué alguien del público no recibiría un anuncio: cuenta de
 * demostración, exenta sin marcar (en lo comercial), sin activar (el
 * propietario no ha confirmado su email), sin nadie a quien escribir, de baja
 * de las novedades y ofertas o con la dirección bloqueada.
 */
export const ANNOUNCEMENT_EXCLUSION_REASONS = [
  'demo',
  'exempt',
  'not_activated',
  'no_recipient',
  'opted_out',
  'blocked',
] as const;
export type AnnouncementExclusionReason = (typeof ANNOUNCEMENT_EXCLUSION_REASONS)[number];
export const ANNOUNCEMENT_EXCLUSION_LABELS: Record<AnnouncementExclusionReason, string> = {
  demo: 'Cuenta de demostración',
  exempt: 'Exenta (no marcada para lo comercial)',
  not_activated: 'Cuenta sin activar',
  no_recipient: 'Sin nadie a quien escribir',
  opted_out: 'De baja de las novedades y ofertas',
  blocked: 'Dirección bloqueada',
};

/** Lista completa del público antes de enviar («Ver a quién»). */
export interface AnnouncementAudienceDto {
  recipients: {
    tenantId: string;
    tenantName: string;
    email: string;
    fullName: string | null;
  }[];
  excluded: {
    tenantId: string;
    tenantName: string;
    /** Null cuando se queda fuera el tenant entero (demo, exenta, sin activar…). */
    email: string | null;
    fullName: string | null;
    reason: AnnouncementExclusionReason;
    /** Detalle (p. ej. por qué está bloqueada). */
    detail: string | null;
  }[];
}

/** «Enviarme una prueba»: el correo, con los datos de un tenant real, al super admin. */
export const AnnouncementTestSendSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .refine((v) => !/[\r\n]/.test(v), 'El asunto va en una sola línea'),
  body: z.string().trim().min(1).max(10_000),
  commercial: z.boolean().default(false),
  /** Para tomar los datos de un destinatario real; sin él, unos de ejemplo. */
  segment: AnnouncementSegmentSchema.optional(),
});
export type AnnouncementTestSendInput = z.infer<typeof AnnouncementTestSendSchema>;

export interface AnnouncementTestSendResultDto {
  /** A quién se ha enviado (el super admin que lo pide). */
  to: string;
  /** De qué tenant se han tomado `{empresa}` y `{nombre}` (null = de ejemplo). */
  tenantName: string | null;
}

// ── Anuncios ────────────────────────────────────────────────────────────────

export const PlatformAnnouncementStatusEnum = z.enum([
  'draft',
  'scheduled',
  'sending',
  'sent',
  'cancelled',
]);
export type PlatformAnnouncementStatus = z.infer<typeof PlatformAnnouncementStatusEnum>;

export const PLATFORM_ANNOUNCEMENT_STATUS_LABELS: Record<PlatformAnnouncementStatus, string> = {
  draft: 'Borrador',
  scheduled: 'Programado',
  sending: 'Enviando',
  sent: 'Enviado',
  cancelled: 'Cancelado',
};

export const SavePlatformAnnouncementSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(3)
    .max(200)
    .refine((v) => !/[\r\n]/.test(v), 'El asunto va en una sola línea'),
  body: z.string().trim().min(1).max(10_000),
  segment: AnnouncementSegmentSchema,
  commercial: z.boolean().default(false),
});
export type SavePlatformAnnouncementInput = z.infer<typeof SavePlatformAnnouncementSchema>;

/** Enviar ya (sin fecha) o programar. */
export const SendPlatformAnnouncementSchema = z.object({
  /** Obligatorio: `null` = enviar ya (un cuerpo vacío no envía nada por error). */
  scheduledFor: z.string().datetime({ offset: true }).nullable(),
});
export type SendPlatformAnnouncementInput = z.infer<typeof SendPlatformAnnouncementSchema>;

export const AnnouncementPreviewSchema = z.object({
  segment: AnnouncementSegmentSchema,
  commercial: z.boolean().default(false),
  /** Solo cuentas que pagan (las encuestas): las pruebas terminadas sin pagar quedan fuera. */
  payingOnly: z.boolean().optional(),
});
export type AnnouncementPreviewInput = z.infer<typeof AnnouncementPreviewSchema>;

export interface AnnouncementPreviewDto {
  tenants: number;
  /** Correos que saldrán (sin los de baja ni las direcciones bloqueadas). */
  recipients: number;
  optedOut: number;
  /** Direcciones bloqueadas por un rebote o una queja: no salen. */
  blocked: number;
  /** Tenants del público que se quedan fuera por ser la cuenta de demostración. */
  demo: number;
  /** Exentas que se quedan fuera de lo comercial (no marcadas). */
  exempt: number;
  /** Tenants sin activar (el propietario no ha confirmado su email). */
  notActivated: number;
  /** Tenants sin nadie a quien escribir. */
  noRecipient: number;
  /** Hasta 10 nombres de ejemplo. */
  sample: string[];
}

export interface PlatformAnnouncementDto {
  id: string;
  subject: string;
  body: string;
  segment: AnnouncementSegment;
  commercial: boolean;
  status: PlatformAnnouncementStatus;
  scheduledFor: string | null;
  sentAt: string | null;
  tenantsCount: number;
  recipientsCount: number;
  optedOutCount: number;
  /**
   * Por destinatario (de los destinatarios guardados del anuncio; los anteriores
   * al 2026-12-05 sin ellos salen del historial de correos): entregados según el
   * aviso del proveedor, rebotados, fallidos (tras los reintentos), aún en la
   * cola, enviados y no enviados por dirección bloqueada.
   */
  delivered: number;
  bounced: number;
  failed: number;
  pending: number;
  sent: number;
  blocked: number;
  /** Lo marcaron como spam (aviso del proveedor; quedan de baja de las novedades y ofertas). */
  complained: number;
  /** Tiene destinatarios guardados: el reenvío va solo a sus fallidos. */
  tracked: boolean;
  /** Por qué no salió (un programado sin nadie a quien enviarlo, un envío a medias). */
  lastError: string | null;
  /** campaign (pantalla Anuncios) o direct (mensaje uno a uno desde Tenants o Pruebas). */
  origin: PlatformAnnouncementOrigin;
  createdByName: string | null;
  scheduledByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const PLATFORM_ANNOUNCEMENT_ORIGINS = ['campaign', 'direct'] as const;
export type PlatformAnnouncementOrigin = (typeof PLATFORM_ANNOUNCEMENT_ORIGINS)[number];

export interface PlatformAnnouncementPageDto {
  items: PlatformAnnouncementDto[];
  nextCursor: string | null;
}

// ── Destinatarios de un anuncio enviado ─────────────────────────────────────

/** Filtros de la lista de destinatarios (cada uno con su recuento). */
export const ANNOUNCEMENT_RECIPIENT_FILTERS = [
  'all',
  'pending',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'failed',
  'opted_out',
  'blocked',
] as const;
export type AnnouncementRecipientFilter = (typeof ANNOUNCEMENT_RECIPIENT_FILTERS)[number];
export const ANNOUNCEMENT_RECIPIENT_FILTER_LABELS: Record<AnnouncementRecipientFilter, string> = {
  all: 'Todos',
  pending: 'En cola',
  sent: 'Enviados',
  delivered: 'Entregados',
  bounced: 'Rebotados',
  complained: 'Marcaron spam',
  failed: 'Fallidos',
  opted_out: 'De baja',
  blocked: 'Bloqueados',
};

export type AnnouncementRecipientStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export interface AnnouncementRecipientDto {
  id: string;
  tenantId: string | null;
  tenantName: string;
  userId: string | null;
  fullName: string | null;
  email: string;
  status: AnnouncementRecipientStatus;
  /** Motivo de no enviado (`opted_out`, `blocked`) o el error del último intento. */
  reason: string | null;
  /** Aviso del proveedor: delivered | bounced | failed | complained. */
  delivery: string | null;
  /** Rondas de envío (0 = el envío; cada reenvío o reanudación suma una). */
  round: number;
  sentAt: string | null;
  /** Su fila en «Correos enviados» (null si se borró a los 180 días o no salió). */
  emailLogId: string | null;
  updatedAt: string;
}

export interface AnnouncementRecipientsPageDto {
  items: AnnouncementRecipientDto[];
  nextCursor: string | null;
  /** Recuento de cada filtro (para las pestañas). */
  counts: Record<AnnouncementRecipientFilter, number>;
}

/** Texto del estado de un destinatario (lista y CSV). */
export function announcementRecipientStateLabel(r: {
  status: string;
  reason: string | null;
  delivery: string | null;
}): string {
  if (r.status === 'pending') return 'En cola';
  if (r.status === 'failed') return 'Fallido';
  if (r.status === 'skipped') {
    if (r.reason === 'opted_out') return 'De baja';
    if (r.reason === 'blocked') return 'Dirección bloqueada';
    return 'No enviado';
  }
  if (r.delivery === 'delivered') return 'Entregado';
  if (r.delivery === 'complained') return 'Marcó spam';
  if (r.delivery === 'bounced') return 'Rebotado';
  if (r.delivery === 'failed') return 'Falló al entregarse';
  return 'Enviado';
}

/** Variables de los anuncios y los correos directos. */
export const ADMIN_MESSAGE_VARIABLES = [
  { key: '{empresa}', label: 'Nombre del tenant' },
  { key: '{nombre}', label: 'Nombre del destinatario' },
] as const;

/**
 * Sustituye `{empresa}` y `{nombre}`. Sin nombre, la variable desaparece con el
 * espacio de delante («Hola {nombre}:» → «Hola:», nunca «Hola ,»). Los valores
 * se insertan tal cual (un `$` del nombre no es un patrón de reemplazo).
 */
export function fillAdminMessageVariables(
  text: string,
  vars: { empresa: string; nombre?: string | null },
): string {
  const nombre = vars.nombre?.trim().split(/\s+/)[0] ?? '';
  const out = text.replace(/\{empresa\}/g, () => vars.empresa);
  if (nombre) return out.replace(/\{nombre\}/g, () => nombre);
  return out
    .replace(/(^|\n)[ \t]*\{nombre\}[ \t]*[,:;]?[ \t]*/g, '$1')
    .replace(/[ \t]*\{nombre\}/g, '');
}

// ── Banners ─────────────────────────────────────────────────────────────────

export const PlatformBannerLevelEnum = z.enum(['info', 'warning', 'critical']);

/** Público de un banner: planes (vacío = todos) y situación del tenant. */
const bannerAudienceFields = {
  plans: z.array(z.string().trim().min(1).max(60)).max(20).default([]),
  /** Situación del tenant (vacío = todos salvo los dados de baja). */
  statuses: z
    .array(z.enum(PLATFORM_BANNER_AUDIENCE_STATES))
    .max(PLATFORM_BANNER_AUDIENCE_STATES.length)
    .default([]),
};

/** «Lo verán N tenants»: a cuántos llega un público antes de guardarlo. */
export const PlatformBannerReachSchema = z.object(bannerAudienceFields);
export type PlatformBannerReachInput = z.infer<typeof PlatformBannerReachSchema>;

export interface PlatformBannerReachDto {
  /** Tenants a los que les toca ahora (sin la cuenta de demostración). */
  tenants: number;
  /** Usuarios activos de esos tenants: cada uno lo ve en su panel. */
  users: number;
  /** Cuántos de esos tenants hay en cada situación. */
  byState: Record<PlatformBannerAudienceState, number>;
  /** Cuentas de demostración que cumplen el público pero no ven banners. */
  demoExcluded: number;
}

export const UpsertPlatformBannerSchema = z
  .object({
    message: z.string().trim().min(3).max(500),
    level: PlatformBannerLevelEnum.default('info'),
    enabled: z.boolean().default(true),
    startsAt: z.string().datetime({ offset: true }).nullable().default(null),
    endsAt: z.string().datetime({ offset: true }).nullable().default(null),
    dismissible: z.boolean().default(true),
    /** Ruta del panel (/…) o dirección https. */
    linkUrl: z
      .string()
      .trim()
      .max(300)
      .regex(/^(\/(?!\/)[A-Za-z0-9/_?=&.#-]*|https:\/\/\S+)$/, 'Ruta del panel o dirección https')
      .nullable()
      .default(null),
    linkLabel: z.string().trim().max(40).nullable().default(null),
    ...bannerAudienceFields,
    priority: z.number().int().min(0).max(100).default(0),
    /** Volver a enseñarlo a quien ya lo cerró aunque no cambie el texto. */
    showAgain: z.boolean().default(false),
  })
  .refine((b) => !b.startsAt || !b.endsAt || Date.parse(b.startsAt) < Date.parse(b.endsAt), {
    message: 'La fecha de fin debe ser posterior a la de inicio',
    path: ['endsAt'],
  });
export type UpsertPlatformBannerInput = z.infer<typeof UpsertPlatformBannerSchema>;

export interface AdminPlatformBannerDto {
  id: string;
  message: string;
  level: 'info' | 'warning' | 'critical';
  enabled: boolean;
  startsAt: string | null;
  endsAt: string | null;
  dismissible: boolean;
  linkUrl: string | null;
  linkLabel: string | null;
  plans: string[];
  statuses: string[];
  priority: number;
  /** Se ve ahora (activo y dentro de sus fechas). */
  live: boolean;
  /** Apagado, programado (aún no empieza), visible o terminado. */
  state: 'off' | 'scheduled' | 'live' | 'ended';
  /** Tenants a los que les toca ahora por su público (sin la demo). */
  reach: number;
  /** Otro banner visible que va antes y llega a todo su público: lo tapa. */
  shadowedBy: { id: string; message: string; dismissible: boolean } | null;
  /** Planes del público que ya no existen (nadie los tiene). */
  unknownPlans: string[];
  /** Usuarios que lo han cerrado después del último cambio de texto. */
  dismissedCount: number;
  /** Lo crea el super admin o sale solo de «Estado del servicio». */
  source: PlatformBannerSource;
  /** Incidencia de «Estado del servicio» que lo creó. */
  serviceIncidentId: string | null;
  /** Cifras desde el último cambio del texto (únicos por usuario). */
  stats: PlatformBannerStatsDto;
  updatedAt: string;
  contentUpdatedAt: string;
}

export interface PlatformBannerStatsDto {
  /** Usuarios que lo han visto. */
  seenUsers: number;
  /** Tenants de esos usuarios. */
  seenTenants: number;
  /** Usuarios que han pulsado su enlace. */
  clickedUsers: number;
  /** Veces que se ha pulsado el enlace. */
  clicks: number;
}

// ── Correos enviados ────────────────────────────────────────────────────────

export interface PlatformEmailStatsWeekDto {
  /** Lunes de la semana (YYYY-MM-DD). */
  week: string;
  sent: number;
  delivered: number;
  bounced: number;
  failed: number;
}

export interface PlatformEmailStatsKindDto {
  kind: string | null;
  total: number;
  delivered: number;
  bounced: number;
  failed: number;
  suppressed: number;
}

/**
 * Lunes (YYYY-MM-DD) de la semana de una fecha, en hora de España: lo enviado
 * un lunes entre las 00:00 y las 02:00 de España es de esa semana, no de la
 * anterior (como pasaba cortando en UTC).
 */
export function madridWeekStart(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const offset = Math.max(0, weekdays.indexOf(get('weekday')));
  const day = new Date(Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day'))));
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString().slice(0, 10);
}

export interface PlatformEmailStatsDto {
  weeks: PlatformEmailStatsWeekDto[];
  byKind: PlatformEmailStatsKindDto[];
}

/** Dirección con rebotes o fallos repetidos (90 días). */
export interface PlatformEmailProblemDto {
  recipient: string;
  tenantId: string | null;
  tenantName: string | null;
  /** Es la de un propietario del tenant. */
  isOwner: boolean;
  bounced: number;
  failed: number;
  /** Correos que no salieron porque la dirección está bloqueada. */
  suppressed: number;
  /** La dirección está en la lista de bloqueo (no recibe nada). */
  blocked: boolean;
  lastError: string | null;
  lastAt: string;
}

export interface PlatformEmailBodyDto {
  html: string | null;
  text: string | null;
}

// ── Mensajes directos ───────────────────────────────────────────────────────

export const MessageFileSchema = z.object({
  key: z.string().min(1).max(500),
  name: z.string().trim().min(1).max(200),
  mimeType: z.string().min(1).max(100),
  size: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
});
export type MessageFile = z.infer<typeof MessageFileSchema>;

export interface MessageFileDto {
  name: string;
  mimeType: string;
  size: number;
}

export const AdminDirectFileUploadSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']),
  size: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
});
export type AdminDirectFileUploadInput = z.infer<typeof AdminDirectFileUploadSchema>;

// ── Correos automáticos editables ───────────────────────────────────────────

export const LIFECYCLE_EMAIL_CODES = [
  'welcome',
  'trial_ending',
  'trial_ended',
  'free_plan_notice',
  'free_plan_ended',
] as const;
export type LifecycleEmailCode = (typeof LIFECYCLE_EMAIL_CODES)[number];

export interface LifecycleEmailDefault {
  label: string;
  description: string;
  subject: string;
  body: string;
  variables: { key: string; label: string }[];
}

const SIGN = '\n\nUn saludo,\nEl equipo de TrasterOS';

/** Textos de serie (Markdown sencillo con variables). */
export const LIFECYCLE_EMAIL_DEFAULTS: Record<LifecycleEmailCode, LifecycleEmailDefault> = {
  welcome: {
    label: 'Bienvenida',
    description:
      'Al activar su cuenta (verificar el email). Va con «Bienvenida (al activar la cuenta)».',
    subject: '¡Bienvenido a TrasterOS!',
    body:
      '¡Bienvenido a TrasterOS, {empresa}!\n\n' +
      'Gracias por darte de alta. Para entrar al panel te pediremos el identificador de tu empresa: **{identificador}**\n\n' +
      'En el Resumen del panel tienes los primeros pasos para empezar a operar: tu local, los tipos de trastero con sus precios, los trasteros (o impórtalos desde un Excel), los datos de tu empresa y cómo te pagan tus inquilinos.\n\n' +
      'Empezar: {enlace_panel}\n\n' +
      'Tu web pública se verá en cuanto crees tu primer local; esta es su dirección: {enlace_web}\n\n' +
      'Si necesitas ayuda, abre un ticket desde Soporte en tu panel.' +
      SIGN,
    variables: [
      { key: '{empresa}', label: 'Nombre del tenant' },
      { key: '{identificador}', label: 'Identificador para entrar' },
      { key: '{enlace_panel}', label: 'Enlace al panel' },
      { key: '{enlace_web}', label: 'Enlace a su web' },
    ],
  },
  trial_ending: {
    label: 'La prueba termina pronto',
    description:
      '7, 3 y 1 día antes del fin de la prueba (si algún día no corrió, sale el último hito alcanzado). Solo a quien aún no ha elegido cómo pagar.',
    subject: 'Tu prueba de TrasterOS termina en {dias}',
    body:
      'Hola, {empresa}:\n\n' +
      'Tu prueba del plan {plan} termina el {fecha}. Para seguir trabajando sin cortes, elige cómo pagar antes de esa fecha: con lo que tienes hoy serían {importe} (IVA incluido).\n\n' +
      '{enlace_pago}\n\n' +
      'Si no lo haces, tu cuenta pasará a solo lectura: verás todos tus datos, pero no podrás cambiar nada hasta que pagues. Al pagar puedes elegir otro plan.\n\n' +
      '{limites}\n\n' +
      '¿Dudas sobre qué plan te conviene? Escríbenos desde Soporte en tu panel.' +
      SIGN,
    variables: [
      { key: '{empresa}', label: 'Nombre del tenant' },
      { key: '{dias}', label: 'Lo que queda («3 días», «1 día», «unas horas»)' },
      { key: '{fecha}', label: 'Día en que termina («18 de diciembre de 2026»)' },
      { key: '{plan}', label: 'Plan de la prueba' },
      { key: '{importe}', label: 'Lo que pagaría con lo que tiene hoy («79,00 € al mes»)' },
      { key: '{enlace_pago}', label: 'Enlace a la suscripción' },
      { key: '{limites}', label: 'Lo que le falta por hacer (si algo)' },
    ],
  },
  trial_ended: {
    label: 'La prueba ha terminado',
    description:
      'Al terminar la prueba sin haber elegido cómo pagar (la cuenta pasa a solo lectura). Va con «La prueba ha terminado».',
    subject: 'Tu prueba de TrasterOS ha terminado',
    body:
      'Hola, {empresa}:\n\n' +
      'Tu prueba de TrasterOS ha terminado y tu cuenta está en solo lectura: tus datos siguen ahí y puedes consultarlos, pero no cambiar nada. Tus inquilinos siguen funcionando con normalidad.\n\n' +
      'Para volver a trabajar, elige cómo pagar el plan {plan} ({importe}, IVA incluido) u otro plan:\n\n' +
      '{enlace_pago}\n\n' +
      'Si en 30 días no has elegido cómo pagar, la cuenta se suspenderá: tu web y el área de clientes de tus inquilinos dejarán de funcionar hasta que pagues.\n\n' +
      '¿Necesitas más tiempo para probar? Escríbenos desde Soporte en tu panel.' +
      SIGN,
    variables: [
      { key: '{empresa}', label: 'Nombre del tenant' },
      { key: '{plan}', label: 'Plan de la prueba' },
      { key: '{importe}', label: 'Lo que pagaría («79,00 € al mes»)' },
      { key: '{enlace_pago}', label: 'Enlace a la suscripción' },
    ],
  },
  free_plan_notice: {
    label: 'El plan gratuito se acaba',
    description: 'Una vez, 30 días antes de pasar a Basic a quien tiene el plan gratuito.',
    subject: 'Tu cuenta de TrasterOS pasa al plan Basic el {fecha}',
    body:
      'Hola, {empresa}:\n\n' +
      'Dejamos de ofrecer el plan gratuito. El {fecha} tu cuenta pasará al plan Basic, que se paga por trastero. Con tus {trasteros} trasteros serían {importe} (IVA incluido).\n\n' +
      'Para seguir trabajando sin cortes, elige cómo pagar antes de esa fecha (o elige otro plan):\n\n' +
      '{enlace_pago}\n\n' +
      'Si no lo haces, ese día tu cuenta quedará en solo lectura hasta que pagues. Tus datos no se pierden.\n\n' +
      '¿Dudas? Escríbenos desde Soporte en tu panel.' +
      SIGN,
    variables: [
      { key: '{empresa}', label: 'Nombre del tenant' },
      { key: '{fecha}', label: 'Día del cambio' },
      { key: '{trasteros}', label: 'Trasteros que tiene hoy' },
      { key: '{importe}', label: 'Lo que pagaría («79,00 € al mes»)' },
      { key: '{enlace_pago}', label: 'Enlace a la suscripción' },
    ],
  },
  free_plan_ended: {
    label: 'Ha pasado al plan Basic',
    description: 'El día en que la cuenta del plan gratuito pasa a Basic sin haber pagado.',
    subject: 'Tu cuenta de TrasterOS ha pasado al plan Basic',
    body:
      'Hola, {empresa}:\n\n' +
      'Como te avisamos, tu cuenta ha pasado al plan Basic ({importe}, IVA incluido). Mientras no elijas cómo pagar, está en solo lectura: puedes consultar tus datos, pero no cambiar nada. Tus inquilinos siguen funcionando con normalidad. Si en 30 días no has elegido cómo pagar, la cuenta se suspenderá.\n\n' +
      '{enlace_pago}\n\n' +
      '¿Dudas? Escríbenos desde Soporte en tu panel.' +
      SIGN,
    variables: [
      { key: '{empresa}', label: 'Nombre del tenant' },
      { key: '{importe}', label: 'Lo que pagaría («79,00 € al mes»)' },
      { key: '{enlace_pago}', label: 'Enlace a la suscripción' },
    ],
  },
};

/** Rellena las variables de un correo automático; quita las líneas que quedan vacías. */
export function fillLifecycleTemplate(text: string, vars: Record<string, string>): string {
  // Solo las variables que se pasan (`{constructor}` o `{__proto__}` no existen).
  const filled = text.replace(/\{([a-z_]+)\}/g, (m, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? (vars[k] ?? m) : m,
  );
  return filled.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Variables de un texto que ese correo no admite (incluidas `{Empresa}` con
 * mayúsculas o `{enlace_pagos}` mal escrito): se avisan al guardar, porque al
 * enviar saldrían con las llaves.
 */
export function lifecycleUnknownVariables(code: LifecycleEmailCode, text: string): string[] {
  const allowed = new Set(LIFECYCLE_EMAIL_DEFAULTS[code].variables.map((v) => v.key.slice(1, -1)));
  const out = new Set<string>();
  for (const m of text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (!allowed.has(m[1]!)) out.add(m[1]!);
  }
  return [...out];
}

/**
 * Enlaces de un texto que no funcionarían: vacíos, sin `https://`, con espacios
 * o de otro tipo (`javascript:`…). Vale un enlace que sea solo una variable
 * (`{enlace_pago}`) o un `mailto:`. Se avisan al guardar.
 */
export function lifecycleBrokenLinks(text: string): string[] {
  const urls: string[] = [];
  for (const m of text.matchAll(/\[[^\]\n]*\]\(([^)\n]*)\)/g)) urls.push(m[1]!.trim());
  for (const m of text.matchAll(/\[\[\s*boton\s*:[^|\]\n]*\|([^\]\n]*)\]\]/gi)) {
    urls.push(m[1]!.trim());
  }
  const bad = urls.filter((u) => {
    if (/^\{[a-z_]+\}$/.test(u)) return false;
    if (/^mailto:[^\s@]+@[^\s@]+$/.test(u)) return false;
    return !/^https:\/\/[^\s/]+\.[^\s/]+\S*$|^https:\/\/\{[a-z_]+\}\S*$/.test(u);
  });
  return [...new Set(bad)];
}

/** Valores de ejemplo de la vista previa (los mismos de cualquier correo automático). */
export const LIFECYCLE_EMAIL_SAMPLE: Record<string, string> = {
  empresa: 'Trasteros García',
  identificador: 'trasteros-garcia',
  enlace_panel: 'https://trasteros.pro/dashboard',
  enlace_web: 'https://trasteros.pro/s/trasteros-garcia',
  enlace_pago: 'https://trasteros.pro/settings/saas-billing',
  dias: '3 días',
  fecha: '18 de diciembre de 2026',
  plan: 'Starter',
  importe: '79,00 € al mes',
  trasteros: '40',
  limites: 'Antes de que termine te falta: crear tu primer local, firmar tu primer contrato.',
};

export const UpdateLifecycleEmailSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().min(3).max(10_000),
});
export type UpdateLifecycleEmailInput = z.infer<typeof UpdateLifecycleEmailSchema>;

export interface LifecycleEmailTemplateDto {
  code: LifecycleEmailCode;
  label: string;
  description: string;
  subject: string;
  body: string;
  /** El super admin lo ha cambiado (si no, es el de serie). */
  custom: boolean;
  variables: { key: string; label: string }[];
  defaultSubject: string;
  defaultBody: string;
  updatedAt: string | null;
}

export const PreviewLifecycleEmailSchema = z.object({
  subject: z.string().max(200),
  body: z.string().max(10_000),
  /** Con los datos reales de este tenant (sin él, los de ejemplo). */
  tenantId: z.string().uuid().optional(),
});
export type PreviewLifecycleEmailInput = z.infer<typeof PreviewLifecycleEmailSchema>;

/** El correo tal como saldría (mismo render que el envío), con valores de ejemplo. */
export interface LifecycleEmailPreviewDto {
  subject: string;
  html: string;
  /** Variables escritas que ese correo no admite (saldrían con las llaves). */
  unknownVariables: string[];
  /** Enlaces que no funcionarían (sin https, vacíos…). */
  brokenLinks: string[];
  /** Nombre del tenant cuyos datos se han usado (null = ejemplo). */
  tenantName: string | null;
}

/** Una versión anterior del texto de un correo (la que se sustituyó). */
export interface LifecycleEmailVersionDto {
  id: string;
  subject: string;
  body: string;
  /** Cuándo se dejó de usar. */
  replacedAt: string;
  /** update | reset | restore */
  reason: string;
  adminName: string | null;
}

export const SendLifecycleTestSchema = PreviewLifecycleEmailSchema;
export type SendLifecycleTestInput = z.infer<typeof SendLifecycleTestSchema>;

/** Dónde se edita un correo automático. */
export type LifecycleMapEditor = 'here' | 'dunning' | 'announcements' | 'none';

export interface LifecycleMapEntryDef {
  key: string;
  label: string;
  when: string;
  recipients: string;
  editor: LifecycleMapEditor;
  /** Plantilla de esta pantalla (si `editor` = here). */
  templateCode?: LifecycleEmailCode;
  /** Pantalla donde se cambia si no es esta. */
  editHref?: string;
  /** Interruptor de esta pantalla que lo apaga. */
  switchKey?: keyof TenantLifecycleSettingsDto;
  /** Dónde se apaga si no es un interruptor de esta pantalla. */
  switchNote?: string;
  /** Prefijos del tipo en `tenant_lifecycle_emails` (precisa la última vez). */
  lifecycleTypes?: string[];
  /** Tipos de `platform_email_logs.kind` (si no pasa por el ciclo de vida). */
  kinds?: string[];
}

const L = (e: LifecycleMapEntryDef): LifecycleMapEntryDef => e;

/** Mapa de lo que la plataforma manda sola a los tenants. */
export const LIFECYCLE_MAP: LifecycleMapEntryDef[] = [
  L({
    key: 'welcome',
    label: 'Bienvenida',
    when: 'Al activar la cuenta (repesca durante 7 días)',
    recipients: 'Propietarios verificados',
    editor: 'here',
    templateCode: 'welcome',
    switchKey: 'sendWelcome',
    lifecycleTypes: ['welcome'],
  }),
  L({
    key: 'trial_ending',
    label: 'La prueba termina pronto',
    when: '7, 3 y 1 día antes del fin',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'here',
    templateCode: 'trial_ending',
    switchKey: 'sendTrialReminders',
    lifecycleTypes: ['trial_t'],
  }),
  L({
    key: 'trial_ended',
    label: 'La prueba ha terminado',
    when: 'Al pasar a solo lectura',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'here',
    templateCode: 'trial_ended',
    switchKey: 'sendTrialEnded',
    lifecycleTypes: ['trial_ended'],
  }),
  L({
    key: 'past_due',
    label: 'Pago de la cuota pendiente',
    when: 'Una vez por periodo',
    recipients: 'Propietarios verificados y facturación',
    editor: 'dunning',
    editHref: '/admin/platform-dunning',
    switchNote: 'Recordatorios de impago',
    lifecycleTypes: ['past_due'],
  }),
  L({
    key: 'free_plan_notice',
    label: 'El plan gratuito se acaba',
    when: '30 días antes de pasar a Basic',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'here',
    templateCode: 'free_plan_notice',
    switchKey: 'sendFreePlan',
    lifecycleTypes: ['free_plan_notice', 'free_plan_ending'],
  }),
  L({
    key: 'free_plan_ended',
    label: 'Ha pasado al plan Basic',
    when: 'El día del paso',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'here',
    templateCode: 'free_plan_ended',
    switchKey: 'sendFreePlan',
    lifecycleTypes: ['free_plan_ended'],
  }),
  L({
    key: 'activation',
    label: 'Ayuda para arrancar la prueba',
    when: 'Días 3, 7 y 12 si falta lo básico',
    recipients: 'Propietarios verificados',
    editor: 'none',
    switchKey: 'sendActivation',
    lifecycleTypes: ['activation_'],
  }),
  L({
    key: 'suspension',
    label: 'Cuenta suspendida',
    when: 'Días 0, 7 y 14 de la suspensión',
    recipients: 'Propietarios verificados y facturación',
    editor: 'none',
    switchKey: 'sendSuspension',
    lifecycleTypes: ['suspension_d'],
  }),
  L({
    key: 'unverified',
    label: 'Cuenta sin activar',
    when: 'A las 24 h y 72 h del registro',
    recipients: 'La dirección del registro',
    editor: 'none',
    switchKey: 'sendUnverified',
    kinds: ['verify_email'],
  }),
  L({
    key: 'extra_trial',
    label: 'Prueba de un extra',
    when: 'Cuando va a acabar y cuando acaba',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'none',
    switchKey: 'sendExtraTrial',
    lifecycleTypes: ['feature_trial'],
  }),
  L({
    key: 'proposal',
    label: 'Propuesta que caduca o deja de valer',
    when: 'Cada hora, si toca',
    recipients: 'Propietarios verificados (o facturación)',
    editor: 'none',
    switchNote: 'No se apaga',
    lifecycleTypes: ['quote_offer'],
  }),
  L({
    key: 'addon_payment',
    label: 'Extra que se cobra aparte',
    when: 'Al contratarlo',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'No se apaga',
    kinds: ['addon_payment'],
  }),
  L({
    key: 'renewal_notice',
    label: 'Aviso de renovación (pago a mano)',
    when: 'Antes de vencer',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'Sus ajustes de renovación',
    kinds: ['renewal_notice'],
  }),
  L({
    key: 'card_notice',
    label: 'Tarjeta rechazada o a punto de caducar',
    when: 'Al rechazo y 30 días antes',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'TPV Redsys: avisos de tarjeta',
    kinds: ['card_notice'],
  }),
  L({
    key: 'sepa_prenotice',
    label: 'Preaviso y avisos de la domiciliación',
    when: 'Al crear la remesa y al caducar el mandato',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'No se apaga',
    kinds: ['sepa_prenotice'],
  }),
  L({
    key: 'sepa_tier',
    label: 'Tramo de domiciliaciones al 90 %',
    when: 'Al acercarse al tramo',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'No se apaga',
    kinds: ['sepa_tier'],
  }),
  L({
    key: 'price_change',
    label: 'Cambio de precio',
    when: 'Al programarlo (30 días antes)',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'Por tenant, al programar el cambio',
    kinds: ['price_change'],
  }),
  L({
    key: 'plan_cancelled',
    label: 'Baja del plan efectiva',
    when: 'El día de la baja',
    recipients: 'Propietarios',
    editor: 'none',
    switchNote: 'No se apaga',
    kinds: ['plan_cancelled'],
  }),
  L({
    key: 'saas_invoice',
    label: 'Factura de la suscripción',
    when: 'Al cobrar',
    recipients: 'Facturación y propietarios',
    editor: 'none',
    switchNote: 'No se apaga',
    kinds: ['saas_invoice'],
  }),
  L({
    key: 'digest',
    label: 'Resumen mensual de novedades',
    when: 'Días 2 a 5, 09:00',
    recipients: 'Usuarios que no se dieron de baja',
    editor: 'announcements',
    editHref: '/admin/product-updates',
    switchNote: 'Baja de «novedades y ofertas», por usuario',
    kinds: ['product_updates_digest'],
  }),
];

export interface LifecycleMapEntryDto extends LifecycleMapEntryDef {
  /** null = el interruptor no es de esta pantalla. */
  enabled: boolean | null;
  lastSentAt: string | null;
  sent30d: number;
}

export interface LifecycleMapDto {
  /** Interruptor general de los correos de ciclo de vida. */
  lifecycleEnabled: boolean;
  entries: LifecycleMapEntryDto[];
}

/** Qué correos automáticos salen: el interruptor general y uno por tipo. */
export const UpdateTenantLifecycleSettingsSchema = z.object({
  lifecycleEnabled: z.boolean(),
  sendWelcome: z.boolean(),
  sendActivation: z.boolean(),
  sendTrialReminders: z.boolean(),
  sendTrialEnded: z.boolean(),
  sendFreePlan: z.boolean(),
  sendSuspension: z.boolean(),
  sendUnverified: z.boolean(),
  sendExtraTrial: z.boolean(),
});
export type UpdateTenantLifecycleSettingsInput = z.infer<
  typeof UpdateTenantLifecycleSettingsSchema
>;
export type TenantLifecycleSettingsDto = UpdateTenantLifecycleSettingsInput;

// ── Encuestas NPS ───────────────────────────────────────────────────────────

export const CreateNpsSurveySchema = z.object({
  name: z.string().trim().min(3).max(120),
  question: z
    .string()
    .trim()
    .min(10)
    .max(300)
    .default('¿Qué probabilidad hay de que recomiendes TrasterOS a otro operador de trasteros?'),
  segment: AnnouncementSegmentSchema,
  /** Recordatorio único a quien no responde, a los N días (vacío = sin recordatorio). */
  reminderDays: z.number().int().min(1).max(60).nullable().optional(),
});
export type CreateNpsSurveyInput = z.infer<typeof CreateNpsSurveySchema>;

/** Ajustes de una encuesta ya creada (no cerrada). */
export const UpdateNpsSurveySettingsSchema = z.object({
  reminderDays: z.number().int().min(1).max(60).nullable().optional(),
  /** Encuesta continua: 30 días tras el primer pago y cada 6 meses. */
  continuous: z.boolean().optional(),
});
export type UpdateNpsSurveySettingsInput = z.infer<typeof UpdateNpsSurveySettingsSchema>;

/** Días tras el primer pago en que la encuesta continua llega a un tenant. */
export const NPS_CONTINUOUS_FIRST_DAYS = 30;
/** Meses entre dos rondas de la encuesta continua. */
export const NPS_CONTINUOUS_EVERY_MONTHS = 6;
/** Notas hasta las que se considera detractor (0-6). */
export const NPS_LOW_SCORE_MAX = 6;

/** Los enlaces de respuesta con un clic (`?s=0..10`) del correo. */
export function npsOneClickRow(url: string): string {
  return Array.from({ length: 11 }, (_, n) => `[${n}](${url}?s=${n})`).join(' · ');
}

export const SubmitNpsResponseSchema = z.object({
  score: z.number().int().min(0).max(10),
  /** Sin comentario = se conserva el que había; vacío = se borra. */
  comment: z.string().trim().max(2000).optional(),
});
export type SubmitNpsResponseInput = z.infer<typeof SubmitNpsResponseSchema>;

export interface NpsSurveyDto {
  id: string;
  name: string;
  question: string;
  segment: AnnouncementSegment;
  status: 'draft' | 'sent' | 'closed';
  sentAt: string | null;
  sent: number;
  responses: number;
  /** % promotores − % detractores (null sin respuestas). */
  nps: number | null;
  promoters: number;
  passives: number;
  detractors: number;
  /** Destinatarios cuyo correo aún no se ha encolado (un envío cortado: se puede reanudar). */
  pendingToSend: number;
  /** Recordatorio único a los N días a quien no ha respondido (null = sin recordatorio). */
  reminderDays: number | null;
  /** Cuántos han recibido ya el recordatorio. */
  reminded: number;
  continuous: boolean;
  createdAt: string;
}

export interface NpsResponseDto {
  id: string;
  tenantId: string;
  tenantName: string;
  email: string;
  score: number;
  comment: string | null;
  respondedAt: string;
  /** Seguimiento ya creado desde esta respuesta. */
  followupId: string | null;
  round: number;
}

export interface NpsSurveyDetailDto extends NpsSurveyDto {
  answers: NpsResponseDto[];
}

/** Lo que ve quien abre el enlace de la encuesta. */
export interface PublicNpsSurveyDto {
  question: string;
  tenantName: string;
  answered: boolean;
  score: number | null;
  /** Su comentario anterior (al cambiar la nota no se pierde). */
  comment: string | null;
  closed: boolean;
}

/** % promotores − % detractores, redondeado. */
export function npsScore(scores: number[]): number | null {
  if (scores.length === 0) return null;
  const promoters = scores.filter((s) => s >= 9).length;
  const detractors = scores.filter((s) => s <= 6).length;
  return Math.round(((promoters - detractors) / scores.length) * 100);
}
