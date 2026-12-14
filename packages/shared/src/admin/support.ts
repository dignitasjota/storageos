import { z } from 'zod';

import type { AdminMaintenanceDto, PublicMaintenanceDto } from './maintenance';

/**
 * Mejoras del soporte del panel del tenant: categorías fijas, filtros de la
 * lista, estado del servicio y plazos de respuesta orientativos.
 */

// ---------------------------------------------------------------------------
// Categorías
// ---------------------------------------------------------------------------

export const SUPPORT_TICKET_CATEGORIES = [
  'billing',
  'access',
  'web',
  'contracts',
  'account',
  'bug',
  'other',
] as const;
export const SupportTicketCategoryEnum = z.enum(SUPPORT_TICKET_CATEGORIES);
export type SupportTicketCategory = z.infer<typeof SupportTicketCategoryEnum>;

export const SUPPORT_TICKET_CATEGORY_LABELS: Record<SupportTicketCategory, string> = {
  billing: 'Facturación y cobros',
  access: 'Accesos y puertas',
  web: 'Web y reservas',
  contracts: 'Contratos e inquilinos',
  account: 'Cuenta y plan',
  bug: 'Errores de la aplicación',
  other: 'Otra',
};

/** Las categorías antiguas (texto libre) se enseñan tal cual. */
export function supportCategoryLabel(category: string | null | undefined): string | null {
  if (!category) return null;
  if (category === 'custom_domain') return 'Dominio propio';
  return (SUPPORT_TICKET_CATEGORY_LABELS as Record<string, string>)[category] ?? category;
}

// ---------------------------------------------------------------------------
// Lista del tenant
// ---------------------------------------------------------------------------

/** Abiertos (abierto o en curso), los que esperan su respuesta y los terminados. */
export const SupportTicketListFilterEnum = z.enum(['open', 'waiting', 'closed']);
export type SupportTicketListFilter = z.infer<typeof SupportTicketListFilterEnum>;

/** Días tras el cierre en los que el negocio aún puede reabrir el ticket. */
export const SUPPORT_TICKET_REOPEN_DAYS = 7;

/** Compañeros en copia de un ticket (como mucho). */
export const SUPPORT_TICKET_MAX_WATCHERS = 10;

export const SetTicketWatchersSchema = z.object({
  userIds: z
    .array(z.string().uuid())
    .max(
      SUPPORT_TICKET_MAX_WATCHERS,
      `Como mucho ${SUPPORT_TICKET_MAX_WATCHERS} personas en copia`,
    ),
});
export type SetTicketWatchersInput = z.infer<typeof SetTicketWatchersSchema>;

export interface SupportTicketWatcherDto {
  userId: string;
  fullName: string;
  email: string;
}

/** Compañero del negocio que se puede poner en copia. */
export interface SupportTeammateDto {
  id: string;
  fullName: string;
  email: string;
}

// ---------------------------------------------------------------------------
// Estado del servicio
// ---------------------------------------------------------------------------

export const ServiceStatusEnum = z.enum(['ok', 'degraded', 'incident']);
export type ServiceStatusValue = z.infer<typeof ServiceStatusEnum>;

export const SERVICE_STATUS_LABELS: Record<ServiceStatusValue, string> = {
  ok: 'Todo funciona con normalidad',
  degraded: 'Funcionamiento degradado',
  incident: 'Incidencia',
};

export const UpdateServiceStatusSchema = z
  .object({
    status: ServiceStatusEnum,
    /** Con «degradado» o «incidencia», avisar también con un banner en el panel de los tenants. */
    showBanner: z.boolean().default(true),
    message: z
      .string()
      .trim()
      .max(500, 'El mensaje no puede pasar de 500 caracteres')
      .optional()
      .or(z.literal('')),
    /**
     * `updatedAt` del estado que se estaba viendo al publicar. Si otra persona
     * ha publicado entretanto, no se pisa (409 `service_status_changed`).
     */
    expectedUpdatedAt: z.string().datetime().optional(),
    /**
     * Avisar también por correo a los propietarios. Solo vale al abrir una
     * incidencia y al resolverla, y hay que marcarlo cada vez.
     */
    emailOwners: z.boolean().default(false),
  })
  .refine((v) => v.status === 'ok' || (v.message ?? '').length >= 5, {
    message: 'Cuenta qué pasa (al menos 5 caracteres)',
    path: ['message'],
  });
export type UpdateServiceStatusInput = z.infer<typeof UpdateServiceStatusSchema>;

export interface ServiceStatusDto {
  status: ServiceStatusValue;
  message: string | null;
  /** Desde cuándo está en este estado (con una incidencia, cuándo empezó). */
  since: string;
  updatedAt: string;
}

/** Cuánto tiempo se sigue diciendo «Resuelto» tras cerrar una incidencia. */
export const SERVICE_RESOLVED_NOTICE_HOURS = 12;

/** Una publicación dentro de una incidencia. `ok` es la de «resuelto». */
export interface ServiceIncidentUpdateDto {
  status: ServiceStatusValue;
  /** Con `ok`, la nota de cierre. */
  message: string | null;
  at: string;
}

/** Lo que consulta el negocio en Soporte. */
export interface TenantServiceStatusDto extends ServiceStatusDto {
  /** Con todo en orden, cuándo se resolvió la última incidencia reciente. */
  resolvedAt: string | null;
  /** Cronología de la incidencia en curso, o de la recién resuelta. */
  updates: ServiceIncidentUpdateDto[];
  /** Mantenimientos anunciados o en marcha. */
  maintenances: PublicMaintenanceDto[];
}

/** El banner que sale solo con la incidencia en curso, con sus cifras. */
export interface ServiceStatusBannerSummaryDto {
  id: string;
  level: 'info' | 'warning' | 'critical';
  message: string;
  /** Se ve ahora en el panel de los tenants. */
  live: boolean;
  /** Tenants a los que les toca. */
  reach: number;
  seenUsers: number;
  seenTenants: number;
  dismissedCount: number;
  /** Otro banner que va por delante y lo tapa a parte (o a todo) su público. */
  shadowedBy: ServiceBannerShadowDto | null;
}

export interface ServiceBannerShadowDto {
  message: string;
  /** Si se puede cerrar, cada usuario verá el de la incidencia al cerrarlo. */
  dismissible: boolean;
  /** A cuántos de los tenants del banner de la incidencia se lo tapa. */
  tenants: number;
}

export interface ServiceIncidentDto {
  id: string;
  status: Exclude<ServiceStatusValue, 'ok'>;
  message: string | null;
  startedAt: string;
  resolvedAt: string | null;
  createdByName: string | null;
  updates: (ServiceIncidentUpdateDto & { createdByName: string | null })[];
  /** Correos enviados a los propietarios al abrir (null = no se pidió). */
  openedEmailCount: number | null;
  resolvedEmailCount: number | null;
}

/** Corregir las horas de una incidencia. */
export const CorrectServiceIncidentSchema = z
  .object({
    startedAt: z.string().datetime().optional(),
    resolvedAt: z.string().datetime().optional(),
  })
  .refine((v) => v.startedAt || v.resolvedAt, {
    message: 'Indica la hora que quieres corregir',
    path: ['startedAt'],
  });
export type CorrectServiceIncidentInput = z.infer<typeof CorrectServiceIncidentSchema>;

export interface AdminServiceStatusDto extends ServiceStatusDto {
  updatedByName: string | null;
  /** Se avisa también con un banner en el panel de los tenants. */
  showBanner: boolean;
  /** Banner de la incidencia en curso (null si no hay o se quitó). */
  banner: ServiceStatusBannerSummaryDto | null;
  /** Últimas incidencias, la más reciente primero. */
  incidents: ServiceIncidentDto[];
  /** Para pedir las anteriores (null si no hay más). */
  incidentsNextCursor: string | null;
  /** Propietarios a los que llegaría el correo opcional. */
  ownerEmailCount: number;
  /** Mantenimientos sin terminar y los últimos terminados o cancelados. */
  maintenances: AdminMaintenanceDto[];
  /** Solo tras publicar pidiendo el correo: cuántos se han puesto en cola, o el fallo. */
  ownersEmail?: { recipients: number } | { error: string };
}

export interface ServiceIncidentPageDto {
  items: ServiceIncidentDto[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Plazos de respuesta
// ---------------------------------------------------------------------------

type Priority = 'low' | 'normal' | 'high' | 'urgent';

/** Lo que solemos tardar si aún hay pocos tickets para calcularlo. */
export const DEFAULT_SUPPORT_RESPONSE_HOURS: Record<Priority, number> = {
  urgent: 2,
  high: 8,
  normal: 24,
  low: 48,
};

/** Tickets respondidos mínimos por prioridad para fiarse de la mediana. */
export const SUPPORT_RESPONSE_MIN_SAMPLE = 5;

export interface SupportResponseTimeDto {
  /** Horas orientativas hasta la primera respuesta. */
  hours: number;
  /** Tickets respondidos en el periodo con esa prioridad. */
  sample: number;
  /** Sale de los tickets reales (si no, es el valor por defecto). */
  fromData: boolean;
}

export interface SupportResponseTimesDto {
  days: number;
  byPriority: Record<Priority, SupportResponseTimeDto>;
}

/** «Solemos responder en unas 3 horas». */
export function supportResponseTimeText(hours: number): string {
  if (hours < 1) return 'Solemos responder en menos de una hora';
  if (hours < 1.5) return 'Solemos responder en una hora más o menos';
  if (hours < 36) return `Solemos responder en unas ${Math.round(hours)} horas`;
  const days = Math.round(hours / 24);
  return `Solemos responder en unos ${days} días`;
}

/** Mediana en horas de una lista de minutos (null si está vacía). */
/**
 * Mediana de la primera respuesta contando también los tickets que siguen sin
 * responder y ya llevan más que esa mediana: calcularla solo con los
 * respondidos daría «unas 2 horas» con una cola de varios días. De cada uno se
 * cuenta lo que lleva esperando (tardará al menos eso).
 */
export function responseMedianHours(
  answeredMinutes: readonly number[],
  waitingMinutes: readonly number[],
): number | null {
  let median = medianHours(answeredMinutes);
  const sorted = [...waitingMinutes].sort((a, b) => a - b);
  const counted: number[] = [];
  // Cada vez que sube la mediana pueden quedar fuera esperas más cortas: se
  // añaden de menor a mayor solo las que la superan.
  for (const w of sorted) {
    if (median !== null && w / 60 <= median) continue;
    counted.push(w);
    median = medianHours([...answeredMinutes, ...counted]);
  }
  return median;
}

export function medianHours(minutes: readonly number[]): number | null {
  if (minutes.length === 0) return null;
  const sorted = [...minutes].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  const median =
    sorted.length % 2 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round((median / 60) * 10) / 10;
}

// ---------------------------------------------------------------------------
// Bandeja del panel admin
// ---------------------------------------------------------------------------

type TicketStatus = 'open' | 'in_progress' | 'waiting_user' | 'resolved' | 'closed';

/** Cambios de estado que puede hacer el equipo de TrasterOS. */
export const SUPPORT_TICKET_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  open: ['in_progress', 'waiting_user', 'resolved', 'closed'],
  in_progress: ['waiting_user', 'resolved', 'closed', 'open'],
  waiting_user: ['in_progress', 'resolved', 'closed', 'open'],
  resolved: ['closed', 'open'],
  closed: ['open'],
};

/** Días que un ticket resuelto espera una respuesta antes de cerrarse solo. */
export const SUPPORT_RESOLVED_CLOSE_DAYS = 7;

/**
 * Rellena las variables de una respuesta guardada. Sin nombre, el saludo queda
 * bien («Hola:» en vez de «Hola, :»).
 */
export function fillCannedText(
  body: string,
  vars: {
    empresa: string;
    nombre: string | null | undefined;
    soporte?: string | null | undefined;
    plan?: string | null | undefined;
  },
): string {
  const name = vars.nombre?.trim().split(/\s+/)[0] ?? '';
  const text = body
    .replaceAll('{empresa}', vars.empresa)
    .replaceAll('{soporte}', vars.soporte?.trim().split(/\s+/)[0] || 'el equipo de TrasterOS')
    .replaceAll('{plan}', vars.plan ?? 'tu plan');
  if (name) return text.replaceAll('{nombre}', name);
  return text.replace(/[ \t]*,?[ \t]*\{nombre\}/g, '').replace(/^[ \t]*[,:][ \t]*/gm, '');
}

export const UpdateAdminTicketSchema = z
  .object({
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
    category: SupportTicketCategoryEnum.nullable().optional(),
  })
  .refine((v) => v.priority !== undefined || v.category !== undefined, {
    message: 'No hay nada que cambiar',
    path: ['priority'],
  });
export type UpdateAdminTicketInput = z.infer<typeof UpdateAdminTicketSchema>;

/** Variables que admiten las respuestas guardadas. */
export const SUPPORT_CANNED_VARIABLES = ['{empresa}', '{nombre}', '{soporte}', '{plan}'] as const;

// ---------------------------------------------------------------------------
// Bandeja: vistas, plazos en horas laborables
// ---------------------------------------------------------------------------

export const ADMIN_TICKET_VIEWS = [
  'todo',
  'mine',
  'unassigned',
  'waiting',
  'snoozed',
  'done',
  'all',
] as const;
export const AdminTicketViewEnum = z.enum(ADMIN_TICKET_VIEWS);
export type AdminTicketView = z.infer<typeof AdminTicketViewEnum>;

export const ADMIN_TICKET_VIEW_LABELS: Record<AdminTicketView, string> = {
  todo: 'Me toca',
  mine: 'Míos',
  unassigned: 'Sin asignar',
  waiting: 'Esperando al cliente',
  snoozed: 'Pospuestos',
  done: 'Terminados',
  all: 'Todos',
};

export type AdminTicketViewCounts = Record<AdminTicketView, number>;

/** Horario de atención del soporte (hora de España), para los plazos. */
export const SUPPORT_SCHEDULE = {
  mon: { open: '09:00', close: '18:00' },
  tue: { open: '09:00', close: '18:00' },
  wed: { open: '09:00', close: '18:00' },
  thu: { open: '09:00', close: '18:00' },
  fri: { open: '09:00', close: '18:00' },
  sat: null,
  sun: null,
};

/** Horas laborables para la primera respuesta, según la prioridad. */
export const SUPPORT_SLA_HOURS: Record<'low' | 'normal' | 'high' | 'urgent', number> = {
  urgent: 2,
  high: 4,
  normal: 9,
  low: 18,
};

/** «vence en 3 h», «fuera de plazo (2 d)». */
export function supportDueLabel(dueAt: string, now = Date.now()): { text: string; late: boolean } {
  const minutes = (new Date(dueAt).getTime() - now) / 60_000;
  const abs = Math.abs(minutes);
  const human =
    abs < 60
      ? `${Math.max(1, Math.round(abs))} min`
      : abs < 48 * 60
        ? `${Math.round(abs / 60)} h`
        : `${Math.round(abs / (24 * 60))} d`;
  return minutes >= 0
    ? { text: `vence en ${human}`, late: false }
    : { text: `fuera de plazo (${human})`, late: true };
}

export const TicketPresenceSchema = z.object({ typing: z.boolean().default(true) });
export type TicketPresenceInput = z.infer<typeof TicketPresenceSchema>;

export const SnoozeTicketSchema = z.object({ until: z.string().datetime().nullable() });
export type SnoozeTicketInput = z.infer<typeof SnoozeTicketSchema>;

export const MergeTicketSchema = z.object({ intoId: z.string().uuid() });
export type MergeTicketInput = z.infer<typeof MergeTicketSchema>;

export const SetTicketIncidentSchema = z.object({ incidentId: z.string().uuid().nullable() });
export type SetTicketIncidentInput = z.infer<typeof SetTicketIncidentSchema>;

export const IncidentReplySchema = z.object({
  body: z
    .string()
    .trim()
    .min(2, 'Escribe el mensaje')
    .max(10_000, 'El mensaje no puede pasar de 10.000 caracteres'),
  resolve: z.boolean().default(false),
});
export type IncidentReplyInput = z.infer<typeof IncidentReplySchema>;

export const RateByLinkSchema = z.object({
  score: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});
export type RateByLinkInput = z.infer<typeof RateByLinkSchema>;

export interface RateByLinkContextDto {
  subject: string;
  alreadyRated: boolean;
  canRate: boolean;
}

export interface AdminTicketContextDto {
  tenant: {
    id: string;
    name: string;
    state: string;
    planName: string | null;
    mrr: number | null;
    healthScore: number | null;
    createdAt: string;
  };
  requester: {
    name: string;
    email: string;
    role: string;
    lastLoginAt: string | null;
  } | null;
  previous: { id: string; subject: string; status: string; createdAt: string }[];
}

export interface AdminSupportIncidentDto {
  id: string;
  status: string;
  message: string | null;
  startedAt: string;
  resolvedAt: string | null;
  /** Tickets enlazados que siguen sin cerrar. */
  openTickets: number;
}
