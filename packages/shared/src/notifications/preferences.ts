import { z } from 'zod';

import type { Permission } from '../auth/permissions';

/**
 * Qué avisos recibe cada persona del equipo fuera de la campana (push en el
 * móvil y Telegram). Los avisos se agrupan por lo que cuentan;
 * cada usuario enciende o apaga grupos por canal. La campana del panel no se
 * filtra nunca.
 */
export const NOTICE_GROUPS = [
  'bookings',
  'contracts_signed',
  'leads',
  'messages',
  'move_outs',
  'payments',
  'collections',
  'billing',
  'tasks',
  'access',
  'deadlines',
] as const;
export type NoticeGroup = (typeof NOTICE_GROUPS)[number];

export interface NoticeGroupInfo {
  label: string;
  description: string;
  /** Sin elegir nada, ¿llega? Los grupos que ya llegaban al móvil, sí. */
  defaultOn: boolean;
  /** Solo lo recibe (y lo ve en su perfil) quien tiene este permiso. */
  permission?: Permission;
  types: readonly string[];
}

export const NOTICE_GROUP_INFO: Record<NoticeGroup, NoticeGroupInfo> = {
  bookings: {
    label: 'Reservas y peticiones',
    description:
      'Reservas online (web, WhatsApp o chat), peticiones de otro trastero y ofertas que interesan.',
    defaultOn: true,
    types: [
      'booking.created',
      'whatsapp.booking',
      'unit_request.created',
      'unit_change.requested',
      'customer.offer_interested',
    ],
  },
  contracts_signed: {
    label: 'Contratos firmados',
    description: 'Cada contrato que se firma.',
    defaultOn: false,
    permission: 'contracts:read',
    types: ['contract.signed'],
  },
  leads: {
    label: 'Contactos',
    description: 'Contactos nuevos, los que te asignan y los que llevan tiempo sin atender.',
    defaultOn: true,
    types: ['lead.created', 'lead.unattended', 'lead.assigned'],
  },
  messages: {
    label: 'Mensajes y valoraciones',
    description:
      'Mensajes de inquilinos, WhatsApp, chat de la web, respuestas de soporte y notas bajas.',
    defaultOn: true,
    types: [
      'customer.message',
      'customer.message_unanswered',
      'customer.conversation_assigned',
      'whatsapp.message',
      'whatsapp.handoff',
      'whatsapp.intent',
      'web_chat.handoff',
      'web_chat.message',
      'support.reply',
      'review.low_score',
    ],
  },
  move_outs: {
    label: 'Bajas',
    description: 'Un inquilino pide la baja.',
    defaultOn: true,
    types: ['contract.move_out_requested'],
  },
  payments: {
    label: 'Pagos y facturas vencidas',
    description: 'Cada pago recibido y cada factura que vence sin pagar.',
    defaultOn: false,
    permission: 'invoices:read',
    types: ['invoice.paid', 'invoice.overdue'],
  },
  collections: {
    label: 'Impagos',
    description:
      'Expedientes de impago, planes de pago incumplidos y quien elige pagar por transferencia o en el local.',
    defaultOn: true,
    types: [
      'payment_plan.broken',
      'collections.long_overdue',
      'collections.case_opened',
      'collections.surplus_to_return',
      'collections.case_closed_paid',
      'collections.deadline_soon',
      'collections.abandonment_possible',
      'collections.stalled',
      'collections.pickup_requested',
      'collections.plan_broken',
      'invoice.offline_payment_chosen',
    ],
  },
  billing: {
    label: 'Problemas de facturación',
    description:
      'Facturas que no se pudieron emitir, cobros duplicados, remesas SEPA y avisos de Veri*Factu.',
    defaultOn: false,
    permission: 'invoices:read',
    types: [
      'invoice.first_invoice_failed',
      'invoice.first_invoice_missing_series',
      'invoice.issue_after_payment_failed',
      'invoice.refund_credit_note_failed',
      'payment.overpaid',
      'payment.dispute_won_unapplied',
      'reservation.signal_not_issued',
      'reservation.signal_credit_pending',
      'reservation.signal_partially_paid',
      'sepa.item_unapplied',
      'sepa.mandates_expiring',
      'sepa.remittance_auto_failed',
      'sepa.remittance_prepared',
      'sepa.remittance_unconfirmed',
      'aeat.certificate_expiring',
      'verifactu.renuncia_not_sent',
      'invoicing_mode.holded_not_ready',
    ],
  },
  tasks: {
    label: 'Incidencias y tareas',
    description: 'Incidencias nuevas y las tareas o incidencias que te asignan.',
    defaultOn: true,
    types: ['incident.created', 'incident.assigned', 'task.assigned'],
  },
  access: {
    label: 'Accesos y cámaras',
    description: 'Alarmas, puertas bloqueadas o sin conexión e intentos de entrada no permitidos.',
    defaultOn: true,
    types: [
      'camera.alarm',
      'access.device_locked',
      'access.cut_attempt',
      'access.night_attempt',
      'access.device_offline',
    ],
  },
  deadlines: {
    label: 'Vencimientos',
    description: 'Vencimientos del negocio y cesiones de trasteros que terminan.',
    defaultOn: true,
    types: [
      'business_reminder.due',
      'unit.cession_expiring',
      'unit.cession_expired',
      'unit.cession_review',
    ],
  },
};

const GROUP_BY_TYPE = new Map<string, NoticeGroup>(
  NOTICE_GROUPS.flatMap((g) => NOTICE_GROUP_INFO[g].types.map((t) => [t, g] as const)),
);

/** Grupo de un tipo de aviso; null = no se elige (p. ej. el resumen del día). */
export function noticeGroupOf(type: string): NoticeGroup | null {
  return GROUP_BY_TYPE.get(type) ?? null;
}

export const NOTICE_CHANNELS = ['push', 'telegram'] as const;
export type NoticeChannel = (typeof NOTICE_CHANNELS)[number];

function storedChannel(raw: unknown, channel: NoticeChannel): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const value = (raw as Record<string, unknown>)[channel];
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** Lo que tiene elegido un usuario en un canal, con los valores por defecto. */
export function resolveNoticePrefs(
  raw: unknown,
  channel: NoticeChannel,
): Record<NoticeGroup, boolean> {
  const stored = storedChannel(raw, channel);
  return Object.fromEntries(
    NOTICE_GROUPS.map((g) => {
      const value = stored[g];
      return [g, typeof value === 'boolean' ? value : NOTICE_GROUP_INFO[g].defaultOn];
    }),
  ) as Record<NoticeGroup, boolean>;
}

/**
 * Permiso de cada aviso, además del de su grupo: lo que no se puede abrir en el
 * panel (rol a medida) tampoco llega al móvil ni a Telegram. Los que se asignan
 * a una persona no lo piden.
 */
export const NOTICE_TYPE_PERMISSIONS: Record<string, Permission> = {
  'lead.created': 'leads:read',
  'lead.unattended': 'leads:read',
  'customer.message': 'customers:read',
  'customer.message_unanswered': 'customers:read',
  'whatsapp.message': 'communications:read',
  'whatsapp.handoff': 'communications:read',
  'whatsapp.intent': 'communications:read',
  'web_chat.handoff': 'communications:read',
  'web_chat.message': 'communications:read',
  'review.low_score': 'reviews:read',
  'payment_plan.broken': 'payments:read',
  'collections.long_overdue': 'collections:read',
  'collections.case_opened': 'collections:read',
  'collections.surplus_to_return': 'collections:read',
  'collections.case_closed_paid': 'collections:read',
  'collections.deadline_soon': 'collections:read',
  'collections.abandonment_possible': 'collections:read',
  'collections.stalled': 'collections:read',
  'collections.pickup_requested': 'collections:read',
  'collections.plan_broken': 'collections:read',
  'invoice.offline_payment_chosen': 'invoices:read',
  'camera.alarm': 'access:read',
  'access.device_locked': 'access:read',
  'access.cut_attempt': 'access:read',
  'access.night_attempt': 'access:read',
  'access.device_offline': 'access:read',
};

/** ¿Quiere este usuario este aviso por este canal (y tiene permiso para verlo)? */
export function wantsNotice(
  raw: unknown,
  channel: NoticeChannel,
  type: string,
  permissions: readonly string[],
): boolean {
  const group = noticeGroupOf(type);
  if (!group) return true;
  const typePermission = NOTICE_TYPE_PERMISSIONS[type];
  if (typePermission && !permissions.includes(typePermission)) return false;
  const { permission } = NOTICE_GROUP_INFO[group];
  if (permission && !permissions.includes(permission)) return false;
  return resolveNoticePrefs(raw, channel)[group];
}

const GroupTogglesSchema = z
  .object(
    Object.fromEntries(NOTICE_GROUPS.map((g) => [g, z.boolean().optional()])) as Record<
      NoticeGroup,
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .strict();

export const UpdateNoticePrefsSchema = z
  .object({ push: GroupTogglesSchema.optional(), telegram: GroupTogglesSchema.optional() })
  .strict();
export type UpdateNoticePrefsInput = z.infer<typeof UpdateNoticePrefsSchema>;

export interface NoticeGroupPrefDto {
  key: NoticeGroup;
  label: string;
  description: string;
  push: boolean;
  telegram: boolean;
}

export interface MyNoticePrefsDto {
  /** Solo los grupos que el usuario puede ver según sus permisos. */
  groups: NoticeGroupPrefDto[];
}
