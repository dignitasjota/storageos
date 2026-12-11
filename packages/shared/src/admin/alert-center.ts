/**
 * Centro de alertas del super admin: qué aviso va por cada canal, horas de
 * silencio, estado de los canales e historial.
 */
import { z } from 'zod';

import { isoToZonedParts, zonedWallTimeToIso } from '../common/spain-time';

export const ADMIN_ALERT_CHANNELS = ['email', 'telegram', 'slack', 'push'] as const;
export type AdminAlertChannel = (typeof ADMIN_ALERT_CHANNELS)[number];

export const ADMIN_ALERT_CHANNEL_LABELS: Record<AdminAlertChannel, string> = {
  email: 'Email',
  telegram: 'Telegram',
  slack: 'Slack',
  push: 'Móvil',
};

export const ADMIN_ALERT_TYPES = [
  'daily',
  'weekly',
  'today',
  'system',
  'security',
  'email_watch',
  'ai_down',
  'ai_spend',
  'ai_limits',
  'business',
  'seo_alert',
  'commercial',
  'contact',
  'lead_unattended',
] as const;
export type AdminAlertType = (typeof ADMIN_ALERT_TYPES)[number];

export interface AdminAlertTypeInfo {
  label: string;
  /** Por dónde puede llegar este aviso. */
  channels: readonly AdminAlertChannel[];
  /** Ni se puede desmarcar ni lo callan las horas de silencio. */
  critical?: boolean;
}

const ALL: readonly AdminAlertChannel[] = ADMIN_ALERT_CHANNELS;
const CHAT: readonly AdminAlertChannel[] = ['telegram', 'slack'];
const CHAT_AND_PUSH: readonly AdminAlertChannel[] = ['telegram', 'slack', 'push'];
const MAIL_AND_CHAT: readonly AdminAlertChannel[] = ['email', 'telegram', 'slack'];

export const ADMIN_ALERT_TYPE_INFO: Record<AdminAlertType, AdminAlertTypeInfo> = {
  daily: { label: 'Aviso diario', channels: MAIL_AND_CHAT },
  weekly: { label: 'Resumen semanal', channels: MAIL_AND_CHAT },
  today: { label: 'Urgente en «Hoy», al momento', channels: CHAT_AND_PUSH },
  system: { label: 'Worker parado y tareas atrasadas', channels: ALL, critical: true },
  security: {
    label: 'Seguridad (fuerza bruta y bloqueos automáticos)',
    channels: ALL,
    critical: true,
  },
  email_watch: { label: 'Correo saliente con problemas', channels: ALL },
  ai_down: { label: 'La IA deja de responder', channels: ALL },
  ai_spend: { label: 'Gasto de IA y pausa por el tope', channels: ALL },
  ai_limits: { label: 'Negocios al límite de IA de WhatsApp', channels: ['push'] },
  business: { label: 'Negocio, al momento', channels: ALL },
  seo_alert: { label: 'Alertas de SEO', channels: CHAT },
  commercial: { label: 'Novedades comerciales', channels: CHAT },
  contact: { label: 'Mensajes de la web', channels: CHAT_AND_PUSH },
  lead_unattended: { label: 'Leads sin atender', channels: CHAT_AND_PUSH },
};

export function isAdminAlertType(value: string): value is AdminAlertType {
  return (ADMIN_ALERT_TYPES as readonly string[]).includes(value);
}

/** Casillas desmarcadas de la tabla «aviso × canal». */
export type AdminAlertChannelsOff = Partial<Record<AdminAlertType, AdminAlertChannel[]>>;

/** Lee lo guardado sin fiarse de su forma. */
export function parseAlertChannelsOff(raw: unknown): AdminAlertChannelsOff {
  const out: AdminAlertChannelsOff = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [type, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!isAdminAlertType(type) || !Array.isArray(list)) continue;
    const info = ADMIN_ALERT_TYPE_INFO[type];
    if (info.critical) continue;
    const off = info.channels.filter((c) => list.includes(c));
    if (off.length > 0) out[type] = off;
  }
  return out;
}

/** ¿Va este aviso por este canal? Un aviso que no está en la tabla va siempre. */
export function isAlertChannelOn(
  off: AdminAlertChannelsOff,
  type: string,
  channel: AdminAlertChannel,
): boolean {
  if (!isAdminAlertType(type) || ADMIN_ALERT_TYPE_INFO[type].critical) return true;
  return !off[type]?.includes(channel);
}

/** A qué fila de la tabla pertenece cada notificación del panel que va al móvil. */
export const ADMIN_PUSH_ALERT_TYPES: Record<string, AdminAlertType> = {
  'today.attention': 'today',
  'system.attention': 'system',
  'security.brute_force': 'security',
  'email.watch': 'email_watch',
  'ai.assistant_failing': 'ai_down',
  'whatsapp_ai.failing': 'ai_down',
  'ai.spend_alert': 'ai_spend',
  'whatsapp_ai.tenant_limit': 'ai_limits',
  'business.alert': 'business',
  'platform_contact.received': 'contact',
  'platform_lead.unattended': 'lead_unattended',
};

/** Las que suenan también en horas de silencio. */
export const ADMIN_CRITICAL_PUSH_TYPES: string[] = Object.entries(ADMIN_PUSH_ALERT_TYPES)
  .filter(([, type]) => ADMIN_ALERT_TYPE_INFO[type].critical)
  .map(([notification]) => notification);

// --- Horas de silencio -------------------------------------------------------

export interface AdminQuietHours {
  enabled: boolean;
  /** HH:MM, hora de España. */
  start: string;
  end: string;
}

/** ¿Estamos en horas de silencio? El tramo puede cruzar la medianoche. */
export function isInQuietHours(now: Date, quiet: AdminQuietHours): boolean {
  if (!quiet.enabled || quiet.start === quiet.end) return false;
  const { time } = isoToZonedParts(now.toISOString());
  return quiet.start < quiet.end
    ? time >= quiet.start && time < quiet.end
    : time >= quiet.start || time < quiet.end;
}

/** Cuándo terminan las horas de silencio en curso (la próxima vez que sea `end`). */
export function quietHoursEnd(now: Date, quiet: AdminQuietHours): Date {
  const { date } = isoToZonedParts(now.toISOString());
  const today = new Date(zonedWallTimeToIso(date, quiet.end));
  if (today > now) return today;
  const next = new Date(`${date}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return new Date(zonedWallTimeToIso(next.toISOString().slice(0, 10), quiet.end));
}

const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora no válida (HH:MM)');

export const UpdateAdminAlertDeliverySchema = z
  .object({
    channelsOff: z
      .record(z.enum(ADMIN_ALERT_TYPES), z.array(z.enum(ADMIN_ALERT_CHANNELS)))
      .optional(),
    quietEnabled: z.boolean().optional(),
    quietStart: TIME.optional(),
    quietEnd: TIME.optional(),
    /** `null` = cada aviso con su ritmo; 0 = sin recordatorios. */
    reminderHours: z.number().int().min(0).max(720).nullable().optional(),
    resolvedNotices: z.boolean().optional(),
    businessInstant: z.boolean().optional(),
  })
  .refine((v) => !v.quietStart || !v.quietEnd || v.quietStart !== v.quietEnd, {
    message: 'El silencio no puede empezar y terminar a la misma hora',
    path: ['quietEnd'],
  });
export type UpdateAdminAlertDeliveryInput = z.infer<typeof UpdateAdminAlertDeliverySchema>;

export interface AdminAlertDeliveryDto {
  channelsOff: AdminAlertChannelsOff;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  reminderHours: number | null;
  resolvedNotices: boolean;
  businessInstant: boolean;
}

// --- Estado de los canales ---------------------------------------------------

export interface AdminAlertChannelStatusDto {
  key: string;
  channel: AdminAlertChannel;
  label: string;
  /** Hay a quién o a dónde enviar. */
  configured: boolean;
  /** Dirección bloqueada (rebote o queja): no le llega nada. */
  blocked: string | null;
  lastOkAt: string | null;
  lastFailAt: string | null;
  lastError: string | null;
  /** El último intento falló. */
  failing: boolean;
}

export interface AdminAlertChannelTestDto {
  key: string;
  channel: AdminAlertChannel;
  label: string;
  ok: boolean;
  error: string | null;
}

// --- Historial ---------------------------------------------------------------

export const AdminAlertHistoryQuerySchema = z.object({
  kind: z.string().trim().max(40).optional(),
  channel: z.enum(ADMIN_ALERT_CHANNELS).optional(),
  failed: z.enum(['1', '0']).optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type AdminAlertHistoryQuery = z.infer<typeof AdminAlertHistoryQuerySchema>;

// --- IA caída ----------------------------------------------------------------

/** Una de las dos IA de la plataforma que ha dejado de responder. */
export interface AdminTodayAiDownDto {
  key: 'assistant' | 'whatsapp';
  label: string;
  since: string;
  error: string | null;
  href: string;
  /** Falla el proveedor principal, pero el de respaldo está contestando. */
  onBackup: boolean;
}
