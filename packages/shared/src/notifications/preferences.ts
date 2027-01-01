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
  'unplaced_payments',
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
  /** Sin elegir nada, al propietario sí le llega aunque `defaultOn` sea falso. */
  defaultOnForOwner?: boolean;
  /**
   * Grupo del que se separó: quien ya eligió en aquel (encendido o apagado)
   * sigue igual hasta que elija en este.
   */
  splitFrom?: NoticeGroup;
  /** Solo lo recibe (y lo ve en su perfil) quien tiene este permiso. */
  permission?: Permission;
  types: readonly string[];
}

export const NOTICE_GROUP_INFO: Record<NoticeGroup, NoticeGroupInfo> = {
  bookings: {
    label: 'Reservas y peticiones',
    description:
      'Reservas online (web, WhatsApp o chat), peticiones de otro trastero, lista de espera y ofertas que interesan.',
    defaultOn: true,
    types: [
      'booking.created',
      'whatsapp.booking',
      'unit_request.created',
      'unit_change.requested',
      'contract.renewal_requested',
      'customer.offer_interested',
      'waitlist.match',
      'waitlist.no_reply',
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
    description:
      'Contactos nuevos, los que te asignan, sus respuestas y los que llevan tiempo sin atender.',
    defaultOn: true,
    types: ['lead.created', 'lead.unattended', 'lead.assigned', 'lead.reply'],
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
      'whatsapp.ai_unavailable',
      'whatsapp.ai_limit_near',
      'web_chat.handoff',
      'web_chat.message',
      'support.reply',
      'review.low_score',
    ],
  },
  move_outs: {
    label: 'Bajas',
    description: 'Un inquilino pide la baja o desiste del contrato.',
    defaultOn: true,
    types: ['contract.move_out_requested', 'contract.withdrawn'],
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
      'Facturas que no se pudieron emitir, cobros duplicados o sin confirmar, remesas SEPA y avisos de Veri*Factu.',
    defaultOn: false,
    permission: 'invoices:read',
    types: [
      'invoice.first_invoice_failed',
      'invoice.first_invoice_missing_series',
      'invoice.recurring_failed',
      'invoice.recurring_not_issued',
      'invoice.unbilled_period',
      'invoice.issue_after_payment_failed',
      'invoice.refund_credit_note_failed',
      'payment.overpaid',
      'payment.stuck',
      'payment.dispute_won_unapplied',
      'reservation.signal_not_issued',
      'reservation.signal_credit_pending',
      'reservation.signal_partially_paid',
      'sepa.item_unapplied',
      'sepa.mandate_live_debit',
      'sepa.mandates_expiring',
      'sepa.remittance_auto_failed',
      'sepa.remittance_incomplete',
      'sepa.remittance_prepared',
      'sepa.remittance_unconfirmed',
      'aeat.certificate_expiring',
      'verifactu.renuncia_not_sent',
      'invoicing_mode.holded_not_ready',
    ],
  },
  unplaced_payments: {
    label: 'Cobros sin colocar',
    description:
      'Cobros de Redsys que hay que revisar a mano: sin aplicar, por un importe que no coincide o aprobados después de denegarse.',
    defaultOn: false,
    defaultOnForOwner: true,
    splitFrom: 'billing',
    permission: 'invoices:read',
    types: [
      'redsys.notice_mismatch',
      'redsys.overpayment_needs_review',
      'redsys.approved_after_denial',
    ],
  },
  tasks: {
    label: 'Incidencias y tareas',
    description: 'Incidencias nuevas y las tareas o incidencias que te asignan.',
    defaultOn: true,
    types: ['incident.created', 'incident.assigned', 'incident.customer_reply', 'task.assigned'],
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
      'access.gateway_offline',
      'access.unknown_codes',
      'access.code_reappeared',
      'access.controller_clock',
      'access.controller_found',
      'access.controller_cert_changed',
      'access.door_forced',
      'access.door_held_open',
      'access.door_tamper',
      'access.door_duress',
      'access.improper_entry',
      'access.door_bruteforce',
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

/**
 * Lo que tiene elegido un usuario en un canal, con los valores por defecto (el
 * propietario tiene alguno propio).
 */
export function resolveNoticePrefs(
  raw: unknown,
  channel: NoticeChannel,
  isOwner = false,
): Record<NoticeGroup, boolean> {
  const stored = storedChannel(raw, channel);
  return Object.fromEntries(
    NOTICE_GROUPS.map((g) => {
      const { defaultOn, defaultOnForOwner, splitFrom } = NOTICE_GROUP_INFO[g];
      const chosen = [stored[g], splitFrom && stored[splitFrom]].find(
        (v): v is boolean => typeof v === 'boolean',
      );
      return [g, chosen ?? (defaultOn || (isOwner && !!defaultOnForOwner))];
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
  'lead.reply': 'leads:read',
  'waitlist.match': 'reservations:read',
  'waitlist.no_reply': 'reservations:read',
  'contract.withdrawn': 'contracts:read',
  'customer.message': 'customers:read',
  'customer.message_unanswered': 'customers:read',
  'whatsapp.message': 'communications:read',
  'whatsapp.handoff': 'communications:read',
  'whatsapp.intent': 'communications:read',
  'whatsapp.ai_unavailable': 'communications:read',
  'whatsapp.ai_limit_near': 'communications:read',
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
  'access.gateway_offline': 'access:read',
  'access.unknown_codes': 'access:read',
  'access.code_reappeared': 'access:read',
  'access.controller_clock': 'access:read',
  'access.controller_found': 'access:read',
  'access.controller_cert_changed': 'access:read',
  'access.door_forced': 'access:read',
  'access.door_held_open': 'access:read',
  'access.door_tamper': 'access:read',
  'access.door_bruteforce': 'access:read',
  'access.door_duress': 'access:read',
  'access.improper_entry': 'access:read',
};

/** ¿Quiere este usuario este aviso por este canal (y tiene permiso para verlo)? */
export function wantsNotice(
  raw: unknown,
  channel: NoticeChannel,
  type: string,
  permissions: readonly string[],
  isOwner = false,
): boolean {
  const group = noticeGroupOf(type);
  if (!group) return true;
  const typePermission = NOTICE_TYPE_PERMISSIONS[type];
  if (typePermission && !permissions.includes(typePermission)) return false;
  const { permission } = NOTICE_GROUP_INFO[group];
  if (permission && !permissions.includes(permission)) return false;
  return resolveNoticePrefs(raw, channel, isOwner)[group];
}

const GroupTogglesSchema = z
  .object(
    Object.fromEntries(NOTICE_GROUPS.map((g) => [g, z.boolean().optional()])) as Record<
      NoticeGroup,
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .strict();

// --- Cuándo llegan: agrupados y horas de silencio ---

/** Con «agrupar», lo que llegue en este rato tras un aviso sale junto al final. */
export const NOTICE_GROUPING_MINUTES = 10;

export interface NoticeDelivery {
  /** Varios avisos seguidos llegan en uno solo. */
  grouping: boolean;
  /** Horas sin avisos (hora del negocio); al terminar llega un resumen. */
  quiet: { enabled: boolean; from: string; to: string };
}

export const DEFAULT_NOTICE_DELIVERY: NoticeDelivery = {
  grouping: false,
  quiet: { enabled: false, from: '22:00', to: '08:00' },
};

/** Llegan siempre al momento: una alarma no espera, y el resumen tiene su hora. */
export const IMMEDIATE_NOTICE_TYPES: readonly string[] = [
  'camera.alarm',
  'access.device_locked',
  'access.night_attempt',
  'today.daily_summary',
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const TimeSchema = z.string().regex(TIME_RE, 'La hora tiene que ser HH:MM');

const QuietHoursSchema = z
  .object({ enabled: z.boolean(), from: TimeSchema, to: TimeSchema })
  .strict()
  .refine((q) => q.from !== q.to, 'La hora de inicio y la de fin no pueden ser la misma');

const DeliverySchema = z
  .object({ grouping: z.boolean().optional(), quiet: QuietHoursSchema.optional() })
  .strict();

/** Lo que tiene elegido un usuario sobre cuándo llegan sus avisos. */
export function resolveNoticeDelivery(raw: unknown): NoticeDelivery {
  const stored =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['delivery'] : undefined;
  const parsed = DeliverySchema.safeParse(stored ?? {});
  const value = parsed.success ? parsed.data : {};
  return {
    grouping: value.grouping ?? DEFAULT_NOTICE_DELIVERY.grouping,
    quiet: value.quiet ?? DEFAULT_NOTICE_DELIVERY.quiet,
  };
}

const toMinutes = (time: string): number => {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
};

/**
 * Minutos que quedan de silencio a las `nowMinutes` (minutos desde medianoche);
 * 0 si ahora se puede avisar. El tramo puede cruzar la medianoche.
 */
export function quietMinutesLeft(quiet: NoticeDelivery['quiet'], nowMinutes: number): number {
  if (!quiet.enabled) return 0;
  const from = toMinutes(quiet.from);
  const to = toMinutes(quiet.to);
  const inside =
    from < to ? nowMinutes >= from && nowMinutes < to : nowMinutes >= from || nowMinutes < to;
  if (!inside) return 0;
  return (to - nowMinutes + 24 * 60) % (24 * 60);
}

export const UpdateNoticePrefsSchema = z
  .object({
    push: GroupTogglesSchema.optional(),
    telegram: GroupTogglesSchema.optional(),
    delivery: DeliverySchema.optional(),
  })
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
  delivery: NoticeDelivery;
}
