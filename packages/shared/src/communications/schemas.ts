import { z } from 'zod';

import { calendarDate } from '../common/calendar-date';

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

// ============================================================================
// Enums
// ============================================================================

export const LeadStatusEnum = z.enum(['new', 'contacted', 'qualified', 'won', 'lost']);
export type LeadStatusValue = z.infer<typeof LeadStatusEnum>;

export const LEAD_STATUS_LABELS: Record<LeadStatusValue, string> = {
  new: 'Nuevo',
  contacted: 'Contactado',
  qualified: 'Cualificado',
  won: 'Ganado',
  lost: 'Perdido',
};

/**
 * Cambios de fase permitidos a mano. «Ganado» no está: se gana al convertir en
 * cliente (o al firmar la reserva online).
 */
export const LEAD_TRANSITIONS: Record<LeadStatusValue, LeadStatusValue[]> = {
  new: ['contacted', 'qualified', 'lost'],
  contacted: ['qualified', 'lost', 'new'],
  qualified: ['lost', 'contacted'],
  won: [],
  lost: ['new'],
};

/**
 * El origen del lead es **texto libre** (no un enum cerrado): el tenant puede dar
 * de alta orígenes propios al vuelo (Idealista, Fotocasa, una campaña concreta…).
 * `LEAD_SOURCE_SUGGESTIONS` son los valores sugeridos en la UI; cualquier otro
 * string normalizado también es válido. `LeadSourceValue` = string por compat.
 */
export type LeadSourceValue = string;

/** Orígenes sugeridos (clave interna → etiqueta legible) para el selector de alta. */
export const LEAD_SOURCE_SUGGESTIONS: { value: string; label: string }[] = [
  { value: 'portal_inmobiliario', label: 'Portal inmobiliario' },
  { value: 'idealista', label: 'Idealista' },
  { value: 'fotocasa', label: 'Fotocasa' },
  { value: 'milanuncios', label: 'Milanuncios' },
  { value: 'wallapop', label: 'Wallapop' },
  { value: 'google', label: 'Google / búsqueda' },
  { value: 'redes_sociales', label: 'Redes sociales' },
  { value: 'phone', label: 'Llamada' },
  { value: 'walkin', label: 'Visita al local' },
  { value: 'referral', label: 'Recomendación' },
  { value: 'boca_a_boca', label: 'Boca a boca' },
  { value: 'cartel', label: 'Cartel / publicidad exterior' },
  { value: 'widget', label: 'Web (formulario)' },
  { value: 'web_chat', label: 'Chat de la web' },
  { value: 'landing', label: 'Landing de promoción' },
  { value: 'blog', label: 'Blog de la web' },
  { value: 'import', label: 'Importado' },
  { value: 'manual', label: 'Alta manual' },
  { value: 'other', label: 'Otro' },
];

const LEAD_SOURCE_LABELS: Record<string, string> = Object.fromEntries(
  LEAD_SOURCE_SUGGESTIONS.map((s) => [s.value, s.label]),
);

/**
 * Normaliza un origen escrito a mano a una clave estable (minúsculas, sin
 * acentos, espacios → `_`), para que «Idealista» y «idealista» no dupliquen.
 */
export function normalizeLeadSource(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

/** Etiqueta legible de un origen (sugerido → su etiqueta; propio → capitalizado). */
export function leadSourceLabel(value: string): string {
  if (LEAD_SOURCE_LABELS[value]) return LEAD_SOURCE_LABELS[value];
  const words = value.replace(/_/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

export const CommunicationChannelEnum = z.enum(['email', 'sms', 'whatsapp']);
export type CommunicationChannelValue = z.infer<typeof CommunicationChannelEnum>;

export const CommunicationStatusEnum = z.enum([
  'pending',
  'processing',
  'sent',
  'delivered',
  'bounced',
  'failed',
  'skipped',
]);
export type CommunicationStatusValue = z.infer<typeof CommunicationStatusEnum>;

export const CommunicationDirectionEnum = z.enum(['outbound', 'inbound']);
export type CommunicationDirectionValue = z.infer<typeof CommunicationDirectionEnum>;

export const MessageTemplateKindEnum = z.enum(['system', 'transactional', 'marketing']);
export type MessageTemplateKindValue = z.infer<typeof MessageTemplateKindEnum>;

export const AutomationTriggerEnum = z.enum([
  'customer_created',
  'contract_signed',
  'contract_ending_soon',
  'contract_ended',
  'invoice_issued',
  'invoice_overdue',
  'invoice_paid',
  'reservation_confirmed',
  'lead_created',
  'review_request',
  'review_submitted',
]);
export type AutomationTriggerValue = z.infer<typeof AutomationTriggerEnum>;

export const AutomationActionTypeEnum = z.enum(['send_email', 'send_whatsapp', 'send_sms']);
export type AutomationActionTypeValue = z.infer<typeof AutomationActionTypeEnum>;

export const AutomationRunStatusEnum = z.enum(['pending', 'succeeded', 'skipped', 'failed']);
export type AutomationRunStatusValue = z.infer<typeof AutomationRunStatusEnum>;

// ============================================================================
// Leads
// ============================================================================

/**
 * La ruta de entrada la manda el navegador (cualquiera puede escribir lo que
 * quiera): se queda en una ruta (`/algo`, sin espacios ni caracteres de control) o
 * se descarta. Evita meter frases en lo que luego leen las pantallas y el asistente.
 */
export function sanitizeLandingPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const first = clean.split(/\s/)[0] ?? '';
  if (!/^\/[^\s]*$/.test(first)) return undefined;
  return first.slice(0, 300);
}

/** Parámetros UTM de tracking de campañas (capturados de la URL). */
export const utmFields = {
  utmSource: z.string().trim().max(120).optional(),
  utmMedium: z.string().trim().max(120).optional(),
  utmCampaign: z.string().trim().max(120).optional(),
  /** Primera página que vio el visitante (la ruta, lo guarda el navegador). */
  landingPath: z
    .string()
    .trim()
    .max(300)
    .optional()
    .transform((v) => sanitizeLandingPath(v)),
};

const clickId = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z0-9_.~-]+$/)
  .optional();

/**
 * Identificadores del clic en un anuncio (Google: `gclid`, `gbraid`, `wbraid`;
 * Meta: `fbclid`), solo si el visitante aceptó todas las cookies. Sirven para
 * contarle a la plataforma qué clics acabaron en contrato.
 */
export const AdClickIdsSchema = z.object({
  gclid: clickId,
  gbraid: clickId,
  wbraid: clickId,
  fbclid: clickId,
  /** Cuándo se hizo el clic (ms desde 1970). */
  at: z.number().int().positive().optional(),
});
export type AdClickIds = z.infer<typeof AdClickIdsSchema>;

export const CreateLeadSchema = z.object({
  /** Origen libre (sugerencias en `LEAD_SOURCE_SUGGESTIONS`); se normaliza a clave. */
  source: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .transform(normalizeLeadSource)
    .pipe(z.string().min(1))
    .default('manual'),
  ...utmFields,
  firstName: optionalText(120),
  lastName: optionalText(120),
  companyName: optionalText(180),
  email: z.string().trim().toLowerCase().email().optional(),
  phone: z.string().trim().max(40).optional(),
  message: optionalText(2000),
  preferredFacilityId: z.string().uuid().optional(),
  preferredUnitTypeId: z.string().uuid().optional(),
  preferredStartDate: calendarDate.optional(),
  estimatedDurationMonths: z.number().int().min(1).max(120).optional(),
  budgetMonthly: z.number().positive().finite().optional(),
  assignedToUserId: z.string().uuid().optional(),
  /** Ha dado su consentimiento expreso para recibir comunicaciones comerciales. */
  marketingConsent: z.boolean().optional(),
  metadata: z.record(z.unknown()).default({}),
});
export type CreateLeadInput = z.infer<typeof CreateLeadSchema>;

/** Texto que se puede vaciar: '' o null lo borran. */
const clearableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === '' ? null : v));
const clearableId = z
  .union([z.literal(''), z.string().uuid()])
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v));

/**
 * Edición de un contacto: lo que no se envía no cambia y '' o null lo vacían
 * (email, teléfono, local, tamaño, fecha, presupuesto, responsable…).
 */
export const UpdateLeadSchema = z
  .object({
    source: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .transform(normalizeLeadSource)
      .pipe(z.string().min(1))
      .optional(),
    ...utmFields,
    firstName: clearableText(120),
    lastName: clearableText(120),
    companyName: clearableText(180),
    email: z
      .union([z.literal(''), z.string().trim().toLowerCase().email()])
      .nullable()
      .optional()
      .transform((v) => (v === '' ? null : v)),
    phone: clearableText(40),
    message: clearableText(2000),
    preferredFacilityId: clearableId,
    preferredUnitTypeId: clearableId,
    preferredStartDate: z
      .union([z.literal(''), calendarDate])
      .nullable()
      .optional()
      .transform((v) => (v === '' ? null : v)),
    estimatedDurationMonths: z.number().int().min(1).max(120).nullable().optional(),
    budgetMonthly: z.number().positive().finite().nullable().optional(),
    assignedToUserId: clearableId,
    metadata: z.record(z.unknown()).optional(),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateLeadInput = z.infer<typeof UpdateLeadSchema>;

/**
 * Consentimiento comercial de un lead (aún no es cliente: sin él no recibe
 * campañas). `consent: false` = se da de baja.
 */
export const SetLeadMarketingSchema = z.object({ consent: z.boolean() });
export type SetLeadMarketingInput = z.infer<typeof SetLeadMarketingSchema>;

/**
 * Dirección en la lista de supresión de correo. `scope: 'all'` (rebote
 * permanente…, global): no se le envía nada. `scope: 'marketing'` (queja de
 * spam, por tenant): no recibe comunicaciones comerciales de ese tenant.
 */
export interface EmailSuppressionDto {
  id: string;
  email: string;
  tenantId: string | null;
  tenantName: string | null;
  scope: 'all' | 'marketing';
  reason: string;
  reasonLabel: string;
  provider: string | null;
  detail: string | null;
  createdAt: string;
}

/**
 * Estado del email de un inquilino en su ficha: bloqueos, si su último correo
 * no le llegó y, si el dominio parece mal escrito, la dirección corregida.
 */
export interface CustomerEmailStatusDto {
  email: string | null;
  suppressions: EmailSuppressionDto[];
  /** Último correo enviado a su email, si rebotó o falló. */
  undelivered: {
    at: string;
    subject: string | null;
    reason: string | null;
    /** Rebote temporal: el proveedor lo sigue intentando unas horas. */
    temporary: boolean;
  } | null;
  /** Su email con el dominio corregido (`@gmial.com` → `@gmail.com`), o null. */
  suggestion: string | null;
}

/** Respuesta del staff a un contacto (lead) por email. */
export const LeadReplySchema = z.object({
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(10_000),
});
export type LeadReplyInput = z.infer<typeof LeadReplySchema>;

/** Página pública de baja de comunicaciones comerciales. */
export interface UnsubscribeInfoDto {
  tenantName: string;
  /** Email del destinatario con parte oculta (p. ej. «j***@gmail.com»). */
  email: string;
  unsubscribed: boolean;
  /**
   * `platform`: novedades y ofertas de TrasterOS a un usuario de un tenant;
   * `tenant`: campañas de un negocio a su inquilino o contacto.
   */
  audience: 'platform' | 'tenant';
}

/** Motivo por el que se pierde un contacto (dato para precios e informes). */
export const LeadLostReasonEnum = z.enum([
  'too_expensive',
  'found_other',
  'not_needed',
  'no_availability',
  'location',
  'no_response',
  'other',
]);
export type LeadLostReason = z.infer<typeof LeadLostReasonEnum>;
export const LEAD_LOST_REASON_LABELS: Record<LeadLostReason, string> = {
  too_expensive: 'Le pareció caro',
  found_other: 'Eligió otro trastero',
  not_needed: 'Ya no lo necesita',
  no_availability: 'No había el tamaño que buscaba',
  location: 'Le pilla lejos',
  no_response: 'No responde',
  other: 'Otro motivo',
};

export const TransitionLeadSchema = z.object({
  status: LeadStatusEnum,
  reason: optionalText(500),
  /** Al pasar a «perdido»: el motivo como dato. */
  lostReasonCode: LeadLostReasonEnum.optional(),
});
export type TransitionLeadInput = z.infer<typeof TransitionLeadSchema>;

export const ConvertLeadSchema = z.object({
  /** Si no se envia, se crea un customer nuevo con los datos del lead. */
  customerId: z.string().uuid().optional(),
  /** Si se envia, se crea reservation atomic. */
  reservation: z
    .object({
      unitId: z.string().uuid(),
      validFrom: z.string().datetime(),
      validUntil: z.string().datetime(),
      depositAmount: z.number().nonnegative().finite().default(0),
    })
    .refine((v) => new Date(v.validUntil).getTime() > new Date(v.validFrom).getTime(), {
      message: 'La reserva tiene que terminar después de empezar',
      path: ['validUntil'],
    })
    .optional(),
});
export type ConvertLeadInput = z.infer<typeof ConvertLeadSchema>;

// ============================================================================
// Message templates
// ============================================================================

export const CreateMessageTemplateSchema = z.object({
  code: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[a-z][a-z0-9_]+$/, 'snake_case minusculas'),
  kind: MessageTemplateKindEnum.default('transactional'),
  channel: CommunicationChannelEnum.default('email'),
  name: z.string().trim().min(1).max(120),
  subject: optionalText(200),
  bodyText: z.string().trim().min(1).max(20000),
  bodyHtml: optionalText(50000),
  locale: z.string().trim().min(2).max(10).default('es-ES'),
  variables: z.array(z.string().trim().min(1).max(60)).default([]),
  /** Plantilla aprobada en Meta WABA (solo channel=whatsapp para envíos proactivos). */
  whatsappTemplateName: optionalText(200),
  whatsappTemplateLanguage: optionalText(10),
  /** Nombres de variables, en orden, mapeadas a los parámetros posicionales {{1}}, {{2}}… */
  whatsappTemplateVariables: z.array(z.string().trim().min(1).max(60)).default([]),
  metadata: z.record(z.unknown()).default({}),
});
export type CreateMessageTemplateInput = z.infer<typeof CreateMessageTemplateSchema>;

export const UpdateMessageTemplateSchema = CreateMessageTemplateSchema.partial()
  .extend({ isActive: z.boolean().optional() })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateMessageTemplateInput = z.infer<typeof UpdateMessageTemplateSchema>;

export const PreviewMessageTemplateSchema = z.object({
  bodyText: z.string().max(20000).optional(),
  bodyHtml: z.string().max(50000).optional(),
  subject: z.string().max(200).optional(),
  variables: z.record(z.unknown()).default({}),
});
export type PreviewMessageTemplateInput = z.infer<typeof PreviewMessageTemplateSchema>;

// ============================================================================
// Communications
// ============================================================================

export const SendCommunicationSchema = z.object({
  channel: CommunicationChannelEnum.default('email'),
  templateId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  leadId: z.string().uuid().optional(),
  recipient: z.string().trim().min(3).max(320),
  subject: optionalText(200),
  bodyText: z.string().trim().min(1).max(20000).optional(),
  bodyHtml: z.string().trim().min(1).max(50000).optional(),
  variables: z.record(z.unknown()).default({}),
  scheduledFor: z.string().datetime().optional(),
  source: optionalText(120),
});
export type SendCommunicationInput = z.infer<typeof SendCommunicationSchema>;

// ============================================================================
// Automation rules
// ============================================================================

export const CreateAutomationRuleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  trigger: AutomationTriggerEnum,
  actionType: AutomationActionTypeEnum.default('send_email'),
  templateId: z.string().uuid().optional(),
  conditions: z.record(z.unknown()).default({}),
  delayMinutes: z
    .number()
    .int()
    .min(0)
    .max(60 * 24 * 30)
    .default(0),
  isActive: z.boolean().default(true),
});
export type CreateAutomationRuleInput = z.infer<typeof CreateAutomationRuleSchema>;

export const UpdateAutomationRuleSchema = CreateAutomationRuleSchema.partial().refine(
  (v) => Object.values(v).some((field) => field !== undefined),
  { message: 'Debes enviar al menos un campo' },
);
export type UpdateAutomationRuleInput = z.infer<typeof UpdateAutomationRuleSchema>;

// ============================================================================
// Widget publico
// ============================================================================

export const WidgetLeadSchema = z.object({
  firstName: z.string().trim().min(1).max(120),
  lastName: optionalText(120),
  email: z.string().trim().toLowerCase().email(),
  phone: z.string().trim().min(6).max(40),
  message: optionalText(2000),
  preferredFacilityId: z.string().uuid().optional(),
  preferredUnitTypeId: z.string().uuid().optional(),
  preferredStartDate: calendarDate.optional(),
  estimatedDurationMonths: z.number().int().min(1).max(120).optional(),
  /** Honeypot: cualquier valor distinto de vacio se trata como bot en el service. */
  hp: z.string().max(200).optional(),
  /** Consentimiento RGPD del tratamiento de datos: obligatorio (debe ser true). */
  acceptsTerms: z.boolean().refine((v) => v === true, 'Debes aceptar el tratamiento de datos'),
  acceptsMarketing: z.boolean().default(false),
  ...utmFields,
});
export type WidgetLeadInput = z.infer<typeof WidgetLeadSchema>;
