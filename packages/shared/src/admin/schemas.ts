import { z } from 'zod';

import { isValidTimeZone } from '../auth/schemas';
import { sanitizeLandingPath } from '../communications/schemas';
import { TenantFeatures } from '../features';
import { MESSAGE_MAX_ATTACHMENTS, MessageAttachmentSchema } from '../messages';
import { Ga4ApiSecretSchema } from '../web/ga4-measurement';

import { AddonPriceTiersSchema } from './catalog';
import { ProfitabilityInputSchema } from './profitability';
import { SepaMandateBandsSchema } from './sepa-mandate-tiers';
import { SUPPORT_TICKET_MAX_WATCHERS, SupportTicketCategoryEnum } from './support';
import { RetentionPlaybookReasonEnum } from './tenant-ops';

/** `sales` = comercial: solo sus pantallas y su cartera. */
export const SuperAdminRoleEnum = z.enum(['superadmin', 'support', 'sales']);
export type SuperAdminRoleValue = z.infer<typeof SuperAdminRoleEnum>;

export const SUPER_ADMIN_ROLE_LABELS: Record<SuperAdminRoleValue, string> = {
  superadmin: 'Superadmin',
  support: 'Soporte',
  sales: 'Comercial',
};

/** Una línea sobre qué puede hacer cada rol. */
export const SUPER_ADMIN_ROLE_HELP: Record<SuperAdminRoleValue, string> = {
  superadmin: 'Acceso total, también cobros, precios, configuración y cuentas.',
  support:
    'Atiende tickets, tenants y leads. No toca cobros, precios, configuración ni cuentas: lo delicado lo pide para que se apruebe.',
  sales: 'Solo ve su cartera de ventas.',
};

export const SupportTicketStatusEnum = z.enum([
  'open',
  'in_progress',
  'waiting_user',
  'resolved',
  'closed',
]);
export type SupportTicketStatusValue = z.infer<typeof SupportTicketStatusEnum>;

export const SupportTicketPriorityEnum = z.enum(['low', 'normal', 'high', 'urgent']);
export type SupportTicketPriorityValue = z.infer<typeof SupportTicketPriorityEnum>;

// ============================================================================
// Super admin auth
// ============================================================================

export const SuperAdminLoginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  // El mismo máximo que al crearla, cambiarla o restablecerla.
  password: z.string().min(8).max(200),
});
export type SuperAdminLoginInput = z.infer<typeof SuperAdminLoginSchema>;

// ============================================================================
// Super admin 2FA
// ============================================================================

export const SuperAdminTwoFactorSetupSchema = z.object({});
export type SuperAdminTwoFactorSetupInput = z.infer<typeof SuperAdminTwoFactorSetupSchema>;

export const SuperAdminTwoFactorVerifySchema = z.object({
  code: z.string().regex(/^\d{6}$/, 'Codigo de 6 digitos'),
});
export type SuperAdminTwoFactorVerifyInput = z.infer<typeof SuperAdminTwoFactorVerifySchema>;

export const SuperAdminTwoFactorDisableSchema = z.object({
  password: z.string().min(8),
});
export type SuperAdminTwoFactorDisableInput = z.infer<typeof SuperAdminTwoFactorDisableSchema>;

export const SuperAdminTwoFactorChallengeSchema = z.object({
  pendingToken: z.string().min(20),
  code: z
    .string()
    .regex(/^(\d{6}|[A-Z0-9]{4}-[A-Z0-9]{4})$/, 'TOTP 6 digitos o recovery XXXX-XXXX'),
});
export type SuperAdminTwoFactorChallengeInput = z.infer<typeof SuperAdminTwoFactorChallengeSchema>;

// ============================================================================
// Tenant admin actions
// ============================================================================

export const AdminTenantActionSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});
export type AdminTenantActionInput = z.infer<typeof AdminTenantActionSchema>;

/** Reactivar un tenant; con `forgivePeriod` se le regala el periodo impagado. */
export const ReactivateTenantSchema = AdminTenantActionSchema.extend({
  forgivePeriod: z.boolean().optional(),
});
export type ReactivateTenantInput = z.infer<typeof ReactivateTenantSchema>;

/** Días de gracia si no se indican: borrar ya hay que pedirlo con `graceDays: 0`. */
export const DEFAULT_ANONYMIZE_GRACE_DAYS = 7;
/** Antigüedad máxima de la exportación para anonimizar sin `force`. */
export const ANONYMIZE_EXPORT_MAX_AGE_DAYS = 7;

export const AnonymizeTenantSchema = AdminTenantActionSchema.extend({
  /** Identificador del tenant, tecleado para confirmar. Lo comprueba el servidor. */
  confirmSlug: z.string().trim().min(1, 'Escribe el identificador del tenant').max(63),
  /** Anonimizar aunque no haya una exportación reciente (no quiere sus datos). */
  force: z.boolean().optional(),
  /**
   * Días de gracia antes de borrar (0-90). 0 = ahora; sin indicar,
   * `DEFAULT_ANONYMIZE_GRACE_DAYS`. Con días, se programa, se avisa al propietario y se puede cancelar hasta entonces.
   */
  graceDays: z.number().int().min(0).max(90).optional(),
  /** Motivo de baja si hay que darlo de baja antes (no lo estaba). */
  // Los mismos valores que `ChurnReasonEnum` (definido más abajo).
  churnReason: z
    .enum(['price', 'missing_features', 'business_closure', 'competitor', 'nonpayment', 'other'])
    .optional(),
});
export type AnonymizeTenantInput = z.infer<typeof AnonymizeTenantSchema>;

/** Alta manual de un tenant desde el panel admin (venta asistida). */
export const AdminCreateTenantSchema = z.object({
  tenantName: z.string().trim().min(2).max(100),
  tenantSlug: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Solo minúsculas, dígitos y guiones')
    .optional(),
  ownerName: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().toLowerCase().email().max(320),
  planSlug: z.string().trim().min(1).max(60),
  /** Días de prueba (0 = activo desde hoy en el plan elegido). */
  trialDays: z.number().int().min(0).max(365),
  note: z.string().trim().max(2000).optional(),
});
export type AdminCreateTenantInput = z.infer<typeof AdminCreateTenantSchema>;

/** «Ignorar» un tenant en la lista de riesgo durante unos días. */
/** Secciones de «En riesgo» (lo que se ignora es solo esa sección). */
export const AtRiskKindEnum = z.enum([
  'trial_expiring',
  'past_due',
  'inactive',
  'low_health',
  'trial_expired',
  'scheduled_end',
  'cancel_at_period_end',
]);
export type AtRiskKind = z.infer<typeof AtRiskKindEnum>;

export const SnoozeRiskSchema = z.object({
  days: z.number().int().min(1).max(180),
  reason: z.string().trim().min(3).max(500),
  /** Sección que se ignora; sin ella (llamadas antiguas), todas. */
  kind: AtRiskKindEnum.optional(),
});
export type SnoozeRiskInput = z.infer<typeof SnoozeRiskSchema>;

/** Reenviar una factura a la AEAT desde el panel admin: el motivo es obligatorio. */
export const AdminResendAeatSchema = z.object({
  reason: z.string().trim().min(3, 'Indica el motivo (mínimo 3 caracteres)').max(500),
});
export type AdminResendAeatInput = z.infer<typeof AdminResendAeatSchema>;

/** Activar un dominio propio: `force` salta las comprobaciones (solo superadmin). */
export const VerifyCustomDomainSchema = z.object({
  force: z.boolean().optional(),
});
export type VerifyCustomDomainInput = z.infer<typeof VerifyCustomDomainSchema>;

/** Vista guardada de una lista del panel admin (por super admin). */
export const AdminSavedViewPageEnum = z.enum([
  'tenants',
  'announcements',
  'health',
  'adoption',
  'usage',
  'leads',
  // Las del comercial (cada uno las suyas).
  'sales_leads',
  'sales_clients',
]);
export type AdminSavedViewPage = z.infer<typeof AdminSavedViewPageEnum>;
/** Las vistas que puede guardar un comercial. */
export const SALES_SAVED_VIEW_PAGES: readonly AdminSavedViewPage[] = [
  'sales_leads',
  'sales_clients',
];
export const CreateAdminSavedViewSchema = z.object({
  page: AdminSavedViewPageEnum,
  name: z.string().trim().min(1).max(80),
  filters: z.record(z.unknown()),
  /** Columnas visibles de la lista, en orden. */
  columns: z.array(z.string().trim().min(1).max(40)).max(40).nullable().optional(),
  /** Orden de la lista. */
  sort: z
    .object({ key: z.string().trim().min(1).max(40), dir: z.union([z.literal(1), z.literal(-1)]) })
    .nullable()
    .optional(),
});
export type CreateAdminSavedViewInput = z.infer<typeof CreateAdminSavedViewSchema>;

/**
 * Motivo de baja (churn) seleccionable al suspender/cancelar un tenant. Alimenta
 * el reporte «churn por razón». Las bajas sin motivo capturado se infieren en el
 * reporte (`nonpayment` si hubo impago, `voluntary` si no, `unknown` residual).
 */
export const ChurnReasonEnum = z.enum([
  'price',
  'missing_features',
  'business_closure',
  'competitor',
  'nonpayment',
  'other',
]);
export type ChurnReason = z.infer<typeof ChurnReasonEnum>;

/** Suspensión de un tenant con motivo de baja opcional. */
export const SuspendTenantSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  churnReason: ChurnReasonEnum.optional(),
});
export type SuspendTenantInput = z.infer<typeof SuspendTenantSchema>;

export const ExtendTrialSchema = z.object({
  days: z.number().int().positive().max(365),
  reason: z.string().trim().min(1).max(500),
});
export type ExtendTrialInput = z.infer<typeof ExtendTrialSchema>;

export const ChangePlanSchema = z.object({
  planSlug: z.string().trim().min(1).max(60),
  reason: z.string().trim().min(1).max(500),
});
export type ChangePlanInput = z.infer<typeof ChangePlanSchema>;

/** Marca/desmarca un tenant como exento de facturación (cuenta interna). */
export const SetBillingExemptSchema = z.object({
  exempt: z.boolean(),
  reason: z.string().trim().max(500).optional(),
});
export type SetBillingExemptInput = z.infer<typeof SetBillingExemptSchema>;

export const ImpersonateSchema = z.object({
  /** Nota interna (no se envía al negocio). */
  reason: z.string().trim().min(5, 'Escribe el motivo (al menos 5 caracteres)').max(500),
  /** Solo lectura: el panel del tenant se ve pero no se puede cambiar nada. */
  readOnly: z.boolean().default(true),
  /** Entrar como este usuario (activo del tenant); sin él, el propietario. */
  userId: z.string().uuid().optional(),
});
export type ImpersonateInput = z.infer<typeof ImpersonateSchema>;

/** Email directo del super admin a un tenant (a sus owners / email de facturación). */
export const AdminEmailTenantSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(10_000),
  /**
   * false = aviso sin respuesta necesaria: no abre ticket, solo queda en
   * «Mensajes de TrasterOS».
   */
  replyExpected: z.boolean().default(true),
  /**
   * Direcciones elegidas (de las que da `GET /admin/tenants/:id/email-recipients`).
   * Sin indicar: los propietarios verificados o, si no hay, el email de facturación.
   */
  recipients: z.array(z.string().trim().toLowerCase().email().max(320)).min(1).max(30).optional(),
  /** Adjuntos ya subidos (`POST /admin/tenants/:id/email/upload-url`). */
  attachments: z
    .array(
      z.object({
        key: z.string().min(1).max(500),
        name: z.string().trim().min(1).max(200),
        mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']),
        size: z
          .number()
          .int()
          .min(1)
          .max(10 * 1024 * 1024),
      }),
    )
    .max(5)
    .default([]),
});
export type AdminEmailTenantInput = z.infer<typeof AdminEmailTenantSchema>;

/**
 * Playbook de retención (1 clic): crea un seguimiento, envía un email de
 * retención al owner y registra la gestión como interacción. La nota es
 * opcional (se anexa al seguimiento y al registro).
 */
export const RetentionPlaybookSchema = z.object({
  note: z.string().trim().max(2000).optional(),
  /** Motivo por el que está en riesgo: elige el texto del correo. */
  reason: RetentionPlaybookReasonEnum.optional(),
  /** Mensaje propio del admin, al principio del correo. */
  message: z.string().trim().max(2000).optional(),
});
export type RetentionPlaybookInput = z.infer<typeof RetentionPlaybookSchema>;

/** Público de un anuncio/broadcast. */
export const AdminBroadcastAudienceEnum = z.enum(['active', 'trial', 'all']);
export type AdminBroadcastAudienceValue = z.infer<typeof AdminBroadcastAudienceEnum>;

/** Anuncio masivo del super admin a los tenants. */
export const AdminBroadcastSchema = z.object({
  audience: AdminBroadcastAudienceEnum,
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(10_000),
  /** Segmentación opcional: restringe (AND con `audience`) a los tenants con esta etiqueta. */
  tag: z.string().trim().min(1).max(40).optional(),
  /**
   * Tenants concretos (acción masiva desde la lista). Si viene, manda sobre
   * `audience` y `tag`: se envía a esos, estén en el estado que estén.
   */
  tenantIds: z.array(z.string().uuid()).min(1).max(500).optional(),
  /**
   * Comunicación comercial (novedades, ofertas): lleva enlace de baja y no llega
   * a quien se dio de baja. Los avisos de servicio (mantenimiento, cambios de
   * condiciones) no la marcan.
   */
  commercial: z.boolean().default(false),
});
export type AdminBroadcastInput = z.infer<typeof AdminBroadcastSchema>;

/** Edición de datos básicos del tenant desde el panel super admin (soporte). */
export const AdminUpdateTenantSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    billingEmail: z.string().trim().email().max(320).nullable().optional(),
    country: z.string().trim().length(2).toUpperCase().optional(),
    currency: z.string().trim().length(3).toUpperCase().optional(),
    timezone: z.string().trim().refine(isValidTimeZone, 'Zona horaria no válida').optional(),
    taxId: z.string().trim().max(40).nullable().optional(),
    billingLegalName: z.string().trim().max(200).nullable().optional(),
    billingAddress: z.string().trim().max(300).nullable().optional(),
    billingCity: z.string().trim().max(120).nullable().optional(),
    billingPostalCode: z.string().trim().max(20).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nada que actualizar' });
export type AdminUpdateTenantInput = z.infer<typeof AdminUpdateTenantSchema>;

// ============================================================================
// Tenant interactions (histórico de conversaciones del super admin con el tenant)
// ============================================================================

export const TenantInteractionTypeEnum = z.enum([
  'note',
  'call',
  'email',
  'meeting',
  'whatsapp',
  'support',
  'other',
]);
export type TenantInteractionTypeValue = z.infer<typeof TenantInteractionTypeEnum>;

export const CreateTenantInteractionSchema = z.object({
  type: TenantInteractionTypeEnum.default('note'),
  content: z.string().trim().min(1).max(5000),
  /** Cuándo ocurrió la conversación (ISO). Por defecto, ahora. */
  occurredAt: z.string().datetime().optional(),
});
export type CreateTenantInteractionInput = z.infer<typeof CreateTenantInteractionSchema>;

export const TenantFollowupStatusEnum = z.enum(['pending', 'done']);
export type TenantFollowupStatusValue = z.infer<typeof TenantFollowupStatusEnum>;

/** Crear un seguimiento/recordatorio sobre un tenant. */
/** Un día real en formato YYYY-MM-DD (2026-13-45 no lo es). */
const realDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Esa fecha no existe');

/** Tope de la bandeja de seguimientos con tenants (la página avisa al llegar). */
export const ADMIN_FOLLOWUPS_LIST_LIMIT = 500;
/** Tope de la bandeja de seguimientos con leads. */
export const PLATFORM_LEAD_FOLLOWUPS_LIST_LIMIT = 300;

export const CreateTenantFollowupSchema = z.object({
  title: z.string().trim().min(1).max(200),
  note: z.string().trim().max(2000).optional(),
  /** Fecha de recordatorio (YYYY-MM-DD). */
  dueDate: realDay,
  /** Super admin que se encarga (null = nadie en concreto). */
  assignedToId: z.string().uuid().nullable().optional(),
});
export type CreateTenantFollowupInput = z.infer<typeof CreateTenantFollowupSchema>;

/** Cambia el estado de un seguimiento (hecho / reabrir). */
export const UpdateTenantFollowupSchema = z
  .object({
    status: TenantFollowupStatusEnum.optional(),
    /** Posponer: nueva fecha (YYYY-MM-DD). */
    dueDate: realDay.optional(),
    assignedToId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nada que cambiar' });
export type UpdateTenantFollowupInput = z.infer<typeof UpdateTenantFollowupSchema>;

// ============================================================================
// Support tickets
// ============================================================================

export const CreateSupportTicketSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(3, 'Escribe un asunto de al menos 3 caracteres')
    .max(200, 'El asunto no puede pasar de 200 caracteres'),
  body: z
    .string()
    .trim()
    .min(1, 'Cuéntanos qué necesitas')
    .max(10_000, 'El mensaje no puede pasar de 10.000 caracteres'),
  priority: SupportTicketPriorityEnum.default('normal'),
  /** Una de la lista fija (las antiguas en texto libre siguen guardadas tal cual). */
  category: SupportTicketCategoryEnum.optional().or(z.literal('')),
  attachment: MessageAttachmentSchema.optional(),
  attachments: z.array(MessageAttachmentSchema).max(MESSAGE_MAX_ATTACHMENTS).optional(),
  /** Pantalla del panel desde la que se escribe (ruta, sin dominio). */
  pageUrl: z
    .string()
    .trim()
    .max(500)
    .regex(/^\/(?!\/)/, 'La pantalla debe ser una ruta del panel')
    .optional(),
  /** Tamaño de la ventana del navegador, «1280x720». */
  screenSize: z
    .string()
    .regex(/^\d{2,5}x\d{2,5}$/)
    .optional(),
  /** Lo que respondió el asistente antes de abrir el ticket. */
  aiAnswer: z.string().trim().max(10_000).optional(),
  /** Compañeros del negocio que reciben en copia los avisos del ticket. */
  watcherUserIds: z.array(z.string().uuid()).max(SUPPORT_TICKET_MAX_WATCHERS).optional(),
});
export type CreateSupportTicketInput = z.infer<typeof CreateSupportTicketSchema>;

/** Lo que el negocio puede cambiar de un ticket suyo. */
export const UpdateSupportTicketSchema = z.object({
  priority: SupportTicketPriorityEnum,
});
export type UpdateSupportTicketInput = z.infer<typeof UpdateSupportTicketSchema>;

export const AddTicketMessageSchema = z
  .object({
    body: z
      .string()
      .trim()
      .max(10_000, 'El mensaje no puede pasar de 10.000 caracteres')
      .default(''),
    isInternal: z.boolean().default(false),
    /** Solo el soporte: responder y darlo por resuelto a la vez. */
    resolve: z.boolean().optional(),
    attachment: MessageAttachmentSchema.optional(),
    attachments: z.array(MessageAttachmentSchema).max(MESSAGE_MAX_ATTACHMENTS).optional(),
  })
  .refine((v) => v.body.length > 0 || v.attachment || (v.attachments?.length ?? 0) > 0, {
    message: 'Escribe un mensaje o adjunta un archivo',
    path: ['body'],
  });
export type AddTicketMessageInput = z.infer<typeof AddTicketMessageSchema>;

export const TransitionTicketSchema = z.object({
  status: SupportTicketStatusEnum,
});
export type TransitionTicketInput = z.infer<typeof TransitionTicketSchema>;

export const AssignTicketSchema = z.object({
  superAdminId: z.string().uuid().nullable(),
});
export type AssignTicketInput = z.infer<typeof AssignTicketSchema>;

// ============================================================================
// SaaS billing
// ============================================================================

/** Ciclo de facturación de la suscripción SaaS (mensual o anual con descuento). */
export const BillingCycleEnum = z.enum(['monthly', 'yearly']);
export type BillingCycle = z.infer<typeof BillingCycleEnum>;

export const CreateCheckoutSessionSchema = z.object({
  planId: z.string().uuid(),
  billingCycle: BillingCycleEnum.default('monthly'),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
  /** Cupón de plataforma (tiene que existir en Stripe). */
  couponCode: z.string().trim().min(2).max(60).optional(),
});
export type CreateCheckoutSessionInput = z.infer<typeof CreateCheckoutSessionSchema>;

export const CreatePortalSessionSchema = z.object({
  returnUrl: z.string().url(),
});
export type CreatePortalSessionInput = z.infer<typeof CreatePortalSessionSchema>;

/** Cambio de plan self-service del tenant (upgrade/downgrade). */
export const SelfChangePlanSchema = z.object({
  planId: z.string().uuid(),
  /** Sin indicar, conserva la periodicidad que paga hoy. */
  billingCycle: BillingCycleEnum.optional(),
  couponCode: z.string().trim().min(2).max(60).optional(),
});
export type SelfChangePlanInput = z.infer<typeof SelfChangePlanSchema>;

/**
 * Origen de un pago de la suscripción SaaS de un tenant. `stripe` lo rellena
 * el webhook automático; el resto se registran a mano desde el panel admin.
 */
export const SaasPaymentProviderEnum = z.enum([
  'stripe',
  'paypal',
  'cash',
  'bank_transfer',
  'other',
  'sepa',
]);
export type SaasPaymentProviderValue = z.infer<typeof SaasPaymentProviderEnum>;

/**
 * Modo de cobro de la suscripción de un tenant. 'stripe' solo se alcanza vía
 * el Checkout (webhook); `setBillingMode` únicamente acepta 'manual'/'sepa'
 * como destino explícito.
 */
export const SubscriptionBillingModeEnum = z.enum(['manual', 'stripe', 'sepa']);
export type SubscriptionBillingMode = z.infer<typeof SubscriptionBillingModeEnum>;

/** Cambia el modo de cobro de la suscripción de un tenant (admin). */
export const SetSubscriptionBillingModeSchema = z.object({
  mode: z.enum(['manual', 'sepa']),
});
export type SetSubscriptionBillingModeInput = z.infer<typeof SetSubscriptionBillingModeSchema>;

/**
 * Registro manual de un pago de la suscripción (efectivo/transferencia/PayPal/…).
 * Extiende el periodo de la suscripción `durationMonths` meses, igual que un
 * cobro de Stripe. La duración la propone el panel (importe ÷ precio del plan)
 * pero el admin puede editarla.
 */
export const CreateManualSaasPaymentSchema = z.object({
  provider: SaasPaymentProviderEnum,
  amount: z.number().positive().max(1_000_000),
  /** Descuento aplicado sobre el precio de lista (informativo). */
  discount: z.number().nonnegative().max(1_000_000).optional(),
  currency: z.string().trim().length(3).toUpperCase().default('EUR'),
  /** Meses que cubre el pago; extiende el periodo (si `extendsPeriod`). */
  durationMonths: z.number().int().min(1).max(36),
  /**
   * `true` (default): pago de la suscripción -> extiende el periodo. `false`:
   * cobro puntual (p. ej. un add-on de un tenant que paga el plan por Stripe) ->
   * registra el ingreso SIN tocar el periodo.
   */
  extendsPeriod: z.boolean().default(true),
  /** Fecha del cobro (ISO). Por defecto, ahora. No puede ser futura. */
  paidAt: z.string().datetime().optional(),
  description: z.string().trim().max(500).optional(),
  /**
   * Código de cupón de plataforma opcional. Si viene, el backend valida el
   * cupón, calcula el descuento (server-side, no se confía en el cliente),
   * lo registra en el pago e incrementa el uso del cupón.
   */
  couponCode: z.string().trim().min(1).max(60).optional(),
  /**
   * Ciclo de la cuota desde este pago (mensual o anual). Sin valor, se queda
   * el que tenga (y un pago de 12 meses al precio anual lo pasa a anual).
   */
  billingCycle: z.enum(['monthly', 'yearly']).optional(),
  /**
   * Con la cuota en Stripe: la suscripción de Stripe se cancela, pasa a pago a
   * mano y el pago salda la cuota que debía (antes el pago se apuntaba y la
   * deuda seguía).
   */
  switchToManual: z.boolean().optional(),
});
export type CreateManualSaasPaymentInput = z.infer<typeof CreateManualSaasPaymentSchema>;

// ============================================================================
// Cupones de plataforma (TrasterOS -> tenant): descuento del cobro SaaS
// ============================================================================

export const PlatformCouponDiscountTypeEnum = z.enum(['percentage', 'fixed']);
export type PlatformCouponDiscountTypeValue = z.infer<typeof PlatformCouponDiscountTypeEnum>;

export const CreatePlatformCouponSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .pipe(
        z
          .string()
          .min(2)
          .max(60)
          .regex(/^[A-Z0-9_-]+$/, 'El código solo admite letras, números, guiones y guiones bajos'),
      ),
    discountType: PlatformCouponDiscountTypeEnum,
    /** % (percentage) o importe fijo en la divisa del pago (fixed). */
    discountValue: z.number().positive().max(1_000_000),
    /** Caduca en (ISO). Sin valor = no caduca. */
    validUntil: z.string().datetime().nullable().optional(),
    /** Usos máximos. Sin valor = ilimitado. */
    maxUses: z.number().int().positive().max(1_000_000).nullable().optional(),
    isActive: z.boolean().default(true),
    /** Solo para estos planes (vacío = todos). */
    planIds: z.array(z.string().uuid()).max(50).default([]),
    /** Solo las primeras N cuotas de cada tenant. */
    durationMonths: z.number().int().min(1).max(120).nullable().optional(),
    /** Un solo uso por tenant. */
    oncePerTenant: z.boolean().default(false),
    /** Se puede usar a partir de (ISO). */
    validFrom: z.string().datetime().nullable().optional(),
    /** Lo pueden usar los comerciales en sus propuestas. */
    salesAllowed: z.boolean().default(false),
  })
  .refine((v) => v.discountType !== 'percentage' || v.discountValue <= 100, {
    message: 'Un descuento porcentual no puede superar el 100 %',
    path: ['discountValue'],
  })
  .refine((v) => !v.validFrom || !v.validUntil || v.validFrom < v.validUntil, {
    message: '«Válido desde» tiene que ser anterior a «Caduca»',
    path: ['validFrom'],
  });
export type CreatePlatformCouponInput = z.infer<typeof CreatePlatformCouponSchema>;

export const UpdatePlatformCouponSchema = z
  .object({
    discountType: PlatformCouponDiscountTypeEnum,
    discountValue: z.number().positive().max(1_000_000),
    validUntil: z.string().datetime().nullable(),
    maxUses: z.number().int().positive().max(1_000_000).nullable(),
    isActive: z.boolean(),
    planIds: z.array(z.string().uuid()).max(50),
    durationMonths: z.number().int().min(1).max(120).nullable(),
    oncePerTenant: z.boolean(),
    validFrom: z.string().datetime().nullable(),
    salesAllowed: z.boolean(),
  })
  .partial()
  .refine(
    (v) => v.discountType !== 'percentage' || v.discountValue == null || v.discountValue <= 100,
    { message: 'Un descuento porcentual no puede superar el 100 %', path: ['discountValue'] },
  )
  .refine((v) => !v.validFrom || !v.validUntil || v.validFrom < v.validUntil, {
    message: '«Válido desde» tiene que ser anterior a «Caduca»',
    path: ['validFrom'],
  });
export type UpdatePlatformCouponInput = z.infer<typeof UpdatePlatformCouponSchema>;

/**
 * Asignar un cupón a la suscripción (el super admin desde el estado de cuenta,
 * o el propio tenant en Suscripción). Queda asignado y lo aplican todas las
 * vías de cobro (Stripe, remesa SEPA, Redsys, pago a mano).
 */
export const AssignSubscriptionCouponSchema = z.object({
  code: z.string().trim().min(2).max(60),
});
export type AssignSubscriptionCouponInput = z.infer<typeof AssignSubscriptionCouponSchema>;

/** Extensión de trial a VARIOS tenants a la vez. */
export const ExtendTrialsBatchSchema = z.object({
  tenantIds: z.array(z.string().uuid()).min(1).max(500),
  days: z.number().int().positive().max(365),
  reason: z.string().trim().min(1).max(500).optional(),
});
export type ExtendTrialsBatchInput = z.infer<typeof ExtendTrialsBatchSchema>;

/** Añadir o quitar etiquetas a varios tenants a la vez. */
export const AdminBulkTagsSchema = z
  .object({
    tenantIds: z.array(z.string().uuid()).min(1).max(500),
    add: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
    remove: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  })
  .refine((v) => v.add.length + v.remove.length > 0, { message: 'Indica alguna etiqueta' });
export type AdminBulkTagsInput = z.infer<typeof AdminBulkTagsSchema>;

// ============================================================================
// Security events (Fase 11A.1)
// ============================================================================

export const SecurityEventTypeEnum = z.enum([
  'login_failed_email_not_found',
  'login_failed_tenant_not_found',
  'login_failed_wrong_password',
  'login_failed_throttled',
  'register_throttled',
  'password_reset_throttled',
  'invitation_token_invalid',
  'refresh_token_reuse',
  'admin_login_failed',
  'admin_two_factor_failed',
  'login_blocked',
  'portal_login_failed',
  'two_factor_failed',
  'session_recovered',
  'api_key_invalid',
]);
export type SecurityEventTypeValue = z.infer<typeof SecurityEventTypeEnum>;

export const ListSecurityEventsSchema = z.object({
  eventType: SecurityEventTypeEnum.optional(),
  emailAttempted: z.string().trim().toLowerCase().max(320).optional(),
  ipAddress: z.string().trim().ip().optional(),
  fromDate: z.coerce.date().optional(),
  toDate: z.coerce.date().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListSecurityEventsInput = z.infer<typeof ListSecurityEventsSchema>;

// ============================================================================
// Super admin audit logs (Fase 12A.3)
// ============================================================================

/**
 * Filtros para listar audit logs del super admin. `action` es un texto libre
 * porque añadiremos nuevos prefijos (admin.*) con el tiempo y no queremos
 * tener que tocar el schema cada vez. La validacion fuerte vive en el
 * service: cualquier string se acepta como filtro.
 */
export const ListSuperAdminAuditLogsSchema = z.object({
  /** `none` = las entradas sin autor (el sistema o alguien sin sesión). */
  superAdminId: z.union([z.string().uuid(), z.literal('none')]).optional(),
  action: z.string().trim().min(1).max(120).optional(),
  targetTenantId: z.string().uuid().optional(),
  fromDate: z.coerce.date().optional(),
  /** Excluida: el inicio del día siguiente al último que se quiere ver. */
  toDate: z.coerce.date().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  /** La petición es para exportar: queda anotada en el propio registro. */
  export: z.enum(['true']).optional(),
});
export type ListSuperAdminAuditLogsInput = z.infer<typeof ListSuperAdminAuditLogsSchema>;

export const ListImpersonationLogsSchema = z.object({
  tenantId: z.string().uuid().optional(),
  superAdminId: z.string().uuid().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
export type ListImpersonationLogsInput = z.infer<typeof ListImpersonationLogsSchema>;

export const UpsertSubscriptionPlanSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'slug invalido'),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(1000).nullable().optional(),
  priceMonthly: z.number().nonnegative().max(1_000_000),
  priceYearly: z.number().nonnegative().max(10_000_000),
  currency: z.string().trim().length(3).default('EUR'),
  features: z.record(z.unknown()).default({}),
  tenantFeatures: z.array(z.enum(TenantFeatures)).default([]),
  stripePriceId: z.string().trim().max(120).nullable().optional(),
  stripePriceIdYearly: z.string().trim().max(120).nullable().optional(),
  maxUnits: z.number().int().nonnegative().nullable().optional(),
  maxFacilities: z.number().int().nonnegative().nullable().optional(),
  maxUsers: z.number().int().nonnegative().nullable().optional(),
  /** Trasteros incluidos en la cuota; los que pasen van a 1 € (extra «Trasteros de más»). */
  includedUnits: z.number().int().min(0).max(100000).nullable().optional(),
  isActive: z.boolean().default(true),
  /** false = oculto: no sale en la web ni en el autoservicio. */
  isPublic: z.boolean().default(true),
});
export type UpsertSubscriptionPlanFormInput = z.infer<typeof UpsertSubscriptionPlanSchema>;

// --- Overrides de feature por tenant (super admin) ---
export const SetTenantFeaturesSchema = z.object({
  overrides: z.array(
    z.object({
      feature: z.enum(TenantFeatures),
      enabled: z.boolean(),
      /** Último día de la cortesía (YYYY-MM-DD, hora de Madrid); null/ausente = sin fecha. */
      expiresAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
    }),
  ),
});

/** Prueba gratis de un extra durante unos días (activa su función). */
export const StartAddonTrialSchema = z.object({
  days: z.number().int().min(1).max(60),
});
export type StartAddonTrialInput = z.infer<typeof StartAddonTrialSchema>;
export type SetTenantFeaturesInput = z.infer<typeof SetTenantFeaturesSchema>;

// --- Gestión de super admins (CRUD) ---
/**
 * La contraseña de quien hace el cambio. La piden crear una cuenta, reactivarla,
 * ascender a superadmin, cambiar un email y la cuenta propietaria: sin ella
 * responde 403 `password_required`.
 */
const ActorPasswordSchema = z.string().max(200).optional();

export const CreateSuperAdminSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  fullName: z.string().trim().min(2).max(120),
  /** Sin contraseña se le envía un enlace para que la elija. */
  password: z.string().min(12).max(200).optional(),
  role: SuperAdminRoleEnum.optional(),
  actorPassword: ActorPasswordSchema,
});
export type CreateSuperAdminInput = z.infer<typeof CreateSuperAdminSchema>;

export const SetSuperAdminActiveSchema = z.object({
  isActive: z.boolean(),
  /** Al desactivar: a quién pasa su trabajo pendiente. Sin nadie, queda sin asignar. */
  handoverToId: z.string().uuid().nullish(),
  /** Al desactivar: quitar su email de «Alertas al admin». */
  removeFromAlerts: z.boolean().optional(),
  /** Al reactivar. */
  actorPassword: ActorPasswordSchema,
});
export type SetSuperAdminActiveInput = z.infer<typeof SetSuperAdminActiveSchema>;

export const SetSuperAdminRoleSchema = z.object({
  role: SuperAdminRoleEnum,
  /** Para ascender a superadmin. */
  actorPassword: ActorPasswordSchema,
});
export type SetSuperAdminRoleInput = z.infer<typeof SetSuperAdminRoleSchema>;

/** Corregir el nombre o el email de una cuenta. */
export const UpdateSuperAdminSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    email: z.string().trim().toLowerCase().email().optional(),
    /** Si cambia el email. */
    actorPassword: ActorPasswordSchema,
  })
  .refine((v) => v.fullName !== undefined || v.email !== undefined, {
    message: 'No hay nada que cambiar',
  });
export type UpdateSuperAdminInput = z.infer<typeof UpdateSuperAdminSchema>;

/** Quitar la verificación en dos pasos a otra cuenta pide la contraseña propia. */
export const ResetSuperAdminTwoFactorSchema = z.object({
  password: z.string().min(1).max(200),
});
export type ResetSuperAdminTwoFactorInput = z.infer<typeof ResetSuperAdminTwoFactorSchema>;

/** Hacer propietaria a una cuenta pide la contraseña de quien lo hace. */
export const SetSuperAdminOwnerSchema = z.object({
  password: z.string().min(1).max(200),
});
export type SetSuperAdminOwnerInput = z.infer<typeof SetSuperAdminOwnerSchema>;

export const ConfirmSuperAdminEmailSchema = z.object({
  token: z.string().min(20).max(300),
});
export type ConfirmSuperAdminEmailInput = z.infer<typeof ConfirmSuperAdminEmailSchema>;

export const SuperAdminChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(12).max(200),
});
export type SuperAdminChangePasswordInput = z.infer<typeof SuperAdminChangePasswordSchema>;

export const SuperAdminForgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
});
export type SuperAdminForgotPasswordInput = z.infer<typeof SuperAdminForgotPasswordSchema>;

export const SuperAdminResetPasswordSchema = z.object({
  token: z.string().min(20).max(300),
  newPassword: z.string().min(12).max(200),
});
export type SuperAdminResetPasswordInput = z.infer<typeof SuperAdminResetPasswordSchema>;

/**
 * Política de acceso al panel admin. Solo se cambia lo que llega: guardar los
 * minutos de las alertas desde una pantalla abierta hace rato no puede quitar
 * una obligación que otro super admin acaba de activar.
 */
export const UpdatePlatformSecuritySettingsSchema = z.object({
  requireAdminTwoFactor: z.boolean().optional(),
  adminTwoFactorGraceDays: z.number().int().min(0).max(30).optional(),
  /** Minutos antes de repetir una alerta del mismo email o IP. */
  alertCooldownMinutes: z.number().int().min(5).max(1440).optional(),
  /** Bloquear solas, un rato, las IP que no paran de fallar. */
  autoBlockEnabled: z.boolean().optional(),
  /** Fallos en una hora desde la misma IP. */
  autoBlockThreshold: z.number().int().min(10).max(1000).optional(),
  autoBlockHours: z.number().int().min(1).max(720).optional(),
});

/** Regenerar los códigos de recuperación pide la contraseña. */
export const SuperAdminTwoFactorRegenerateSchema = z.object({
  password: z.string().min(1).max(200),
});
export type SuperAdminTwoFactorRegenerateInput = z.infer<
  typeof SuperAdminTwoFactorRegenerateSchema
>;

/** Avisos de «Hoy» que se pueden apartar unos días. */
export const TodaySnoozeKindEnum = z.enum([
  'addon_charge',
  'past_due',
  'renewal',
  'trial',
  'stale_addon',
  'ticket',
  'webhook',
  'aeat',
  'certificate',
  'holded',
  'device',
  'cron',
  'override',
  'contact',
  'domain',
  'invoice_data',
  'rgpd',
  'nps',
  'activation',
  'lead_followup',
  'payment_failure',
  'inactive',
  'stale_lead',
  'email_health',
  'trial_expired',
]);
export type TodaySnoozeKind = z.infer<typeof TodaySnoozeKindEnum>;

export const CreateTodaySnoozeSchema = z.object({
  kind: TodaySnoozeKindEnum,
  ref: z.string().trim().min(1).max(200),
  label: z.string().trim().max(200).optional(),
  days: z.number().int().min(1).max(90),
  reason: z.string().trim().max(300).optional(),
});
export type CreateTodaySnoozeInput = z.infer<typeof CreateTodaySnoozeSchema>;

/** Un aviso de «Hoy» elegido con su casilla para una acción en lote. */
export const TodayBatchItemSchema = z.object({
  kind: TodaySnoozeKindEnum,
  ref: z.string().trim().min(1).max(200),
  label: z.string().trim().max(200).optional(),
});
export type TodayBatchItem = z.infer<typeof TodayBatchItemSchema>;

/**
 * Acción en lote de «Hoy»: apartar 7 o 30 días (todo), asignarme (tickets y
 * leads) o recordar el pago (impagos y cobros fallidos; solo el rol superadmin).
 */
export const TodayBatchSchema = z
  .object({
    action: z.enum(['snooze', 'assign', 'remind']),
    days: z.number().int().min(1).max(90).optional(),
    items: z.array(TodayBatchItemSchema).min(1).max(100),
  })
  .refine((v) => v.action !== 'snooze' || v.days !== undefined, {
    message: 'Indica cuántos días se aparta',
    path: ['days'],
  });
export type TodayBatchInput = z.infer<typeof TodayBatchSchema>;

/** Trabajos fallidos de las colas sobre los que actuar desde «Hoy». */
export const TodayFailedJobsSchema = z
  .object({
    jobs: z
      .array(
        z.object({
          queue: z.string().trim().min(1).max(60),
          id: z.string().trim().min(1).max(200),
        }),
      )
      .max(100)
      .default([]),
    /** Todos los fallidos de «Hoy», no solo los que se ven. */
    all: z.boolean().optional(),
  })
  .refine((v) => v.all || v.jobs.length > 0, {
    message: 'Elige al menos un trabajo',
    path: ['jobs'],
  });
export type TodayFailedJobsInput = z.input<typeof TodayFailedJobsSchema>;

/** Encargar un aviso a alguien del equipo (null = a nadie). */
export const AssignTodaySchema = z.object({
  kind: TodaySnoozeKindEnum,
  ref: z.string().trim().min(1).max(200),
  label: z.string().trim().max(200).optional(),
  superAdminId: z.string().uuid().nullable(),
});
export type AssignTodayInput = z.infer<typeof AssignTodaySchema>;

/** Resumen personal de «Hoy». */
export const TodaySummarySettingsSchema = z.object({
  hour: z.number().int().min(0).max(23).nullable(),
  email: z.boolean(),
  push: z.boolean(),
});
export type TodaySummarySettingsInput = z.infer<typeof TodaySummarySettingsSchema>;

/** Deshacer un aviso recién apartado. */
export const UndoTodaySnoozeSchema = z.object({
  kind: TodaySnoozeKindEnum,
  ref: z.string().trim().min(1).max(200),
});
export type UndoTodaySnoozeInput = z.infer<typeof UndoTodaySnoozeSchema>;

/** Bloquear una IP o un email en las entradas. Sin horas, hasta quitarlo a mano. */
export const CreateSecurityBlockSchema = z
  .object({
    kind: z.enum(['ip', 'email']),
    value: z.string().trim().toLowerCase().min(3).max(320),
    reason: z.string().trim().max(300).optional(),
    expiresInHours: z.number().int().min(1).max(8760).optional(),
    /** Confirma que se quiere acortar un bloqueo que ya existía. */
    replace: z.boolean().optional(),
    /** Confirma el bloqueo de una IP desde la que hay un super admin conectado. */
    confirmAdminIp: z.boolean().optional(),
  })
  .refine(
    (b) =>
      b.kind === 'ip'
        ? z.string().ip().safeParse(b.value).success
        : z.string().email().safeParse(b.value).success,
    { message: 'El valor no es válido', path: ['value'] },
  );
export type CreateSecurityBlockInput = z.infer<typeof CreateSecurityBlockSchema>;
export type UpdatePlatformSecuritySettingsInput = z.infer<
  typeof UpdatePlatformSecuritySettingsSchema
>;

// --- Alertas proactivas de plataforma ---
export const UpdatePlatformAlertSettingsSchema = z.object({
  enabled: z.boolean(),
  /** Uno o varios emails separados por comas. */
  alertEmail: z
    .string()
    .trim()
    .max(500)
    .refine(
      (v) =>
        v === '' ||
        v
          .split(',')
          .map((e) => e.trim())
          .every((e) => z.string().email().safeParse(e).success),
      'Algún email no es válido',
    )
    .nullable(),
  notifyPastDue: z.boolean(),
  notifyTrialExpiring: z.boolean(),
  trialExpiringDays: z.number().int().min(1).max(30),
  // Emails automáticos de ciclo de vida al tenant (bienvenida/trial/past_due).
  // Opcionales: son una sección de config independiente del mismo singleton, así
  // un PUT que solo toque las alertas del admin no necesita reenviarlos.
  lifecycleEnabled: z.boolean().optional(),
  sendWelcome: z.boolean().optional(),
  sendTrialReminders: z.boolean().optional(),
  sendPastDue: z.boolean().optional(),
  sendActivation: z.boolean().optional(),
  // Resumen semanal de KPIs por email al super admin. Opcional, misma razón.
  weeklyDigestEnabled: z.boolean().optional(),
  instantAlertsEnabled: z.boolean().optional(),
  dailyHour: z.number().int().min(0).max(23).optional(),
  chatContactEnabled: z.boolean().optional(),
});
export type UpdatePlatformAlertSettingsInput = z.infer<typeof UpdatePlatformAlertSettingsSchema>;

/**
 * Avisos por chat del panel admin. Token y webhook: `''` los quita y sin
 * enviar no cambian (no se devuelven nunca).
 */
export const UpdateChatAlertSettingsSchema = z.object({
  telegramBotToken: z
    .string()
    .trim()
    .regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, 'Token de bot no válido')
    .or(z.literal(''))
    .optional(),
  telegramChatId: z
    .string()
    .trim()
    .regex(/^(-?\d{3,20}|@[A-Za-z0-9_]{5,32})$/, 'Chat no válido (número o @canal)')
    .or(z.literal(''))
    .optional(),
  slackWebhookUrl: z
    .string()
    .trim()
    .regex(/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/, 'Webhook de Slack no válido')
    .or(z.literal(''))
    .optional(),
  dailyEnabled: z.boolean().optional(),
  weeklyEnabled: z.boolean().optional(),
  commercialEnabled: z.boolean().optional(),
});
export type UpdateChatAlertSettingsInput = z.infer<typeof UpdateChatAlertSettingsSchema>;

/** Datos fiscales del emisor (TrasterOS) para las facturas de suscripción. */
export const UpdatePlatformBillingSettingsSchema = z.object({
  legalName: z.string().trim().max(200).default(''),
  taxId: z.string().trim().max(40).default(''),
  address: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  postalCode: z.string().trim().max(20).nullable().optional(),
  country: z.string().trim().length(2).default('ES'),
  email: z.string().trim().email().max(200).nullable().optional().or(z.literal('')),
  taxRate: z.number().min(0).max(100).default(21),
  seriesPrefix: z.string().trim().min(1).max(20).default('SAAS'),
  enabled: z.boolean().default(false),
  /** Los precios de planes y extras incluyen el IVA (true) o son +IVA (false). Omitido = no cambia. */
  pricesIncludeVat: z.boolean().optional(),
  /**
   * Slug del tenant del negocio propio de la SL (sus facturas entran en la
   * exportación para la asesoría). Omitido = no cambia; '' = quitarlo.
   */
  ownTenantSlug: z.string().trim().max(100).optional(),
});
export type UpdatePlatformBillingSettingsInput = z.infer<
  typeof UpdatePlatformBillingSettingsSchema
>;

/** Emitir manualmente la factura de un pago de suscripción. */
export const IssuePlatformInvoiceSchema = z.object({
  paymentId: z.string().uuid(),
});

/**
 * Rectificar una factura de suscripción (va a una serie propia de rectificativas).
 * - `substitution`: la sustituye con los mismos importes y los datos fiscales
 *   actuales del tenant (corrige razón social, NIF o domicilio).
 * - `differences`: abono en negativo; `amount` (IVA incluido) para uno parcial,
 *   omitido = abono total (anula la factura).
 */
export const RectifyPlatformInvoiceSchema = z.object({
  method: z.enum(['substitution', 'differences']),
  /** R4 «resto de causas» (habitual) o R1 «error fundado en derecho / art. 80 LIVA». */
  rectificationType: z.enum(['R1', 'R4']).default('R4'),
  reason: z.string().trim().min(3, 'Indica el motivo').max(500),
  amount: z.number().positive().max(1_000_000).optional(),
});
export type RectifyPlatformInvoiceInput = z.infer<typeof RectifyPlatformInvoiceSchema>;

const dunningDays = (label: string, min: number) =>
  z
    .number({
      required_error: `Indica los días del ${label}`,
      invalid_type_error: `Escribe un número de días en el ${label}`,
    })
    .int(`El ${label} tiene que ser un número entero de días`)
    .min(min, `El ${label} no puede ser menor de ${min} días`)
    .max(365, `El ${label} no puede pasar de 365 días`);

/**
 * Recordatorios de impago. Cada campo es opcional: lo que no llega se queda
 * como estaba (un `{}` no apaga nada). Los días van estrictamente en orden
 * (el servidor lo comprueba con lo guardado si no llegan los tres).
 */
export const UpdatePlatformDunningSettingsSchema = z
  .object({
    enabled: z.boolean({ invalid_type_error: 'Indica si los recordatorios están activados' }),
    reminder1Days: dunningDays('primer recordatorio', 0),
    reminder2Days: dunningDays('segundo recordatorio', 1),
    suspendDays: dunningDays('paso de suspensión', 2),
  })
  .partial()
  .refine(
    (v) =>
      v.reminder1Days === undefined ||
      v.reminder2Days === undefined ||
      v.reminder1Days < v.reminder2Days,
    {
      message: 'El segundo recordatorio tiene que ir al menos un día después del primero',
      path: ['reminder2Days'],
    },
  )
  .refine(
    (v) =>
      v.reminder2Days === undefined ||
      v.suspendDays === undefined ||
      v.reminder2Days < v.suspendDays,
    {
      message: 'La suspensión tiene que ir al menos un día después del segundo recordatorio',
      path: ['suspendDays'],
    },
  );
export type UpdatePlatformDunningSettingsInput = z.infer<
  typeof UpdatePlatformDunningSettingsSchema
>;

/** Oferta fundador de la web de TrasterOS (sección de precios). */
export const UpdatePlatformFounderOfferSchema = z.object({
  enabled: z.boolean(),
  title: z.string().trim().min(1).max(80),
  text: z.string().trim().min(1).max(400),
  /** Precio tachado de la puesta en marcha (p. ej. «490€»); vacío = sin esa línea. */
  setupStrike: z.string().trim().max(30),
  /** Texto junto al precio tachado; vacío = sin esa línea. */
  setupText: z.string().trim().max(200),
});
export type UpdatePlatformFounderOfferInput = z.infer<typeof UpdatePlatformFounderOfferSchema>;

/**
 * Logo de la web de TrasterOS. Sin SVG a propósito: se sirve desde el dominio
 * de ficheros (mismo sitio que la app) y un SVG puede llevar scripts.
 */
export const PLATFORM_LOGO_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const PLATFORM_LOGO_MAX_BYTES = 1024 * 1024;
export const RequestPlatformLogoUploadSchema = z.object({
  mimeType: z.enum(PLATFORM_LOGO_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(PLATFORM_LOGO_MAX_BYTES),
});
export type RequestPlatformLogoUploadInput = z.infer<typeof RequestPlatformLogoUploadSchema>;
/**
 * Imagen para redes. Sin WebP: la dirección `/opengraph-image` la repinta con
 * `next/og`, que no lo sabe leer.
 */
/** Título y descripción de la portada mientras no se escriban otros. */
export const DEFAULT_PLATFORM_TITLE = 'Software de gestión de trasteros y self-storage | TrasterOS';
/** ≈155 caracteres: lo que Google muestra sin cortar. */
export const DEFAULT_PLATFORM_DESCRIPTION =
  'Gestiona tu self-storage en la nube: contratos con firma electrónica, facturación Veri*Factu, cobros por SEPA y Bizum, accesos y CRM. Prueba gratis 30 días.';

export const PLATFORM_OG_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export const RequestPlatformOgUploadSchema = z.object({
  mimeType: z.enum(PLATFORM_OG_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(PLATFORM_LOGO_MAX_BYTES),
});

/** Fija el logo subido (su key) o lo quita (null = logo de la marca). */
export const SetPlatformLogoSchema = z.object({ key: z.string().max(300).nullable() });
export type SetPlatformLogoInput = z.infer<typeof SetPlatformLogoSchema>;

/** Opciones del formulario de contacto de la web de TrasterOS. */
export const CONTACT_UNITS_OPTIONS = [
  'Menos de 50',
  'De 50 a 200',
  'De 200 a 500',
  'Más de 500',
] as const;
export const CONTACT_PROFILE_OPTIONS = [
  'Tengo uno o varios locales de trasteros',
  'Gestiono trasteros o viviendas de otros propietarios',
  'Quiero alquilar viviendas además de trasteros',
  'Estoy abriendo mi primer local',
  'Otro',
] as const;

/** Ajustes del formulario de contacto (panel admin → Web de TrasterOS). */
export const UpdatePlatformContactSettingsSchema = z.object({
  enabled: z.boolean(),
  /** A dónde llegan los mensajes; vacío = el formulario no se muestra. */
  email: z.string().trim().toLowerCase().email().or(z.literal('')),
  title: z.string().trim().min(1).max(80),
  subtitle: z.string().trim().max(300),
  showPhone: z.boolean(),
  requirePhone: z.boolean(),
  showCompany: z.boolean(),
  showUnits: z.boolean(),
  showProfile: z.boolean(),
});
export type UpdatePlatformContactSettingsInput = z.infer<
  typeof UpdatePlatformContactSettingsSchema
>;

/** Envío del formulario de contacto de la web (público). */
/**
 * Qué se envía desde la web de TrasterOS: el formulario de contacto, la
 * petición de una demo o el informe de la calculadora de rentabilidad. Todos
 * entran en Leads del panel admin (cada uno con su origen).
 */
export const PLATFORM_CONTACT_KINDS = [
  'contact',
  'demo',
  'calculator',
  'blog',
  'success_story',
] as const;
export const PlatformContactKindEnum = z.enum(PLATFORM_CONTACT_KINDS);
export type PlatformContactKind = z.infer<typeof PlatformContactKindEnum>;

export const SubmitPlatformContactSchema = z
  .object({
    kind: PlatformContactKindEnum.default('contact'),
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().toLowerCase().email().max(200),
    phone: z.string().trim().max(30).optional().or(z.literal('')),
    company: z.string().trim().max(160).optional().or(z.literal('')),
    units: z.string().trim().max(40).optional().or(z.literal('')),
    profile: z.string().trim().max(120).optional().or(z.literal('')),
    /** Obligatorio en el contacto; en la demo y la calculadora, opcional. */
    message: z.string().trim().max(4000).optional().or(z.literal('')),
    /** Datos de la calculadora (solo con `kind: 'calculator'`). */
    calculator: ProfitabilityInputSchema.optional(),
    acceptPrivacy: z.literal(true),
    /** Trampa para bots: un humano no la rellena. */
    hp: z.string().max(200).optional(),
    /** Sello que la web pide al cargar el formulario (antispam). */
    formToken: z.string().max(200).optional(),
    /** De dónde vino la visita (lo guarda el navegador). */
    utmSource: z.string().trim().max(120).optional(),
    utmMedium: z.string().trim().max(120).optional(),
    utmCampaign: z.string().trim().max(120).optional(),
    /** Primera página que vio el visitante (la ruta). */
    landingPath: z
      .string()
      .trim()
      .max(300)
      .optional()
      .transform((v) => sanitizeLandingPath(v)),
    /** Código del comercial (de su enlace o escrito a mano). */
    salesCode: z.string().trim().max(40).optional(),
    /** Acepta recibir novedades y ofertas de TrasterOS (casilla del formulario del blog). */
    acceptsMarketing: z.boolean().optional(),
    /** Entrada del blog desde la que se envía (solo con `kind: 'blog'`). */
    postSlug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,119}$/)
      .optional(),
    /** Caso de éxito desde el que se envía (solo con `kind: 'success_story'`). */
    storySlug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'success_story' && !v.storySlug) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storySlug'],
        message: 'Falta el caso de éxito',
      });
    }
    if (v.kind === 'blog' && !v.postSlug) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['postSlug'],
        message: 'Falta la entrada del blog',
      });
    }
    if (v.kind === 'contact' && (v.message?.trim().length ?? 0) < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message'],
        message: 'El mensaje debe tener al menos 10 caracteres',
      });
    }
    if (v.kind === 'calculator' && !v.calculator) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['calculator'],
        message: 'Faltan los datos de la calculadora',
      });
    }
  });
export type SubmitPlatformContactInput = z.infer<typeof SubmitPlatformContactSchema>;

// --- Add-ons facturables del SaaS ---------------------------------------
export const UpsertSaasAddonSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Slug inválido (minúsculas, dígitos, guiones)')
    .min(2)
    .max(60),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).optional().or(z.literal('')),
  priceMonthly: z.number().min(0).max(100000),
  /** Feature que activa al asignar (slug de TenantFeature); '' = ninguna. */
  feature: z.string().trim().max(60).optional().or(z.literal('')),
  /** Capacidad que aporta el add-on (por unidad de quantity); amplía los límites del plan. */
  grantsUnits: z.number().int().min(0).max(100000).optional().nullable(),
  grantsFacilities: z.number().int().min(0).max(1000).optional().nullable(),
  grantsUsers: z.number().int().min(0).max(1000).optional().nullable(),
  grantsAiQueries: z.number().int().min(0).max(100000).optional().nullable(),
  /** Respuestas al mes que suma a la IA de WhatsApp y al chat con IA de la web (por unidad). */
  grantsWhatsappReplies: z.number().int().min(0).max(100000).optional().nullable(),
  grantsWebChatReplies: z.number().int().min(0).max(100000).optional().nullable(),
  /** Precio por tramos de cantidad; vacío o null = precio único. */
  priceTiers: AddonPriceTiersSchema.nullable().optional(),
  /** Solo en estos planes (slugs); vacío = en cualquiera. */
  planSlugs: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  /** Cantidad máxima por cliente (null = sin tope). */
  maxQuantity: z.number().int().min(1).max(999).nullable().optional(),
  /** Tramos de importe fijo (solo el extra interno de las domiciliaciones SEPA). */
  amountBands: SepaMandateBandsSchema.nullable().optional(),
  isActive: z.boolean().default(true),
});
export type UpsertSaasAddonInput = z.infer<typeof UpsertSaasAddonSchema>;

export const AssignAddonSchema = z.object({
  addonId: z.string().uuid(),
  quantity: z.number().int().min(1).max(999).default(1),
  /** Precio a aplicar (céntimos→€); si se omite, el del catálogo. */
  priceMonthly: z.number().min(0).max(100000).optional(),
  notes: z.string().trim().max(500).optional(),
});
export type AssignAddonInput = z.infer<typeof AssignAddonSchema>;

/** Quitar un extra del tenant (super admin). */
export const RemoveTenantAddonQuerySchema = z.object({
  /**
   * Condonar lo que debe de este extra. Sin esto, un extra con meses sin
   * pagar no se borra: queda «cancelado con deuda» hasta que se cobre.
   */
  forgiveDebt: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
  /**
   * Darlo de baja al final del mes pagado (como cuando lo cancela el tenant)
   * en vez de quitarlo ya.
   */
  atPeriodEnd: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .optional()
    .transform((v) => v === true || v === 'true'),
});

/** El tenant contrata un add-on por self-service (quantity opcional). */
export const SelfAssignAddonSchema = z.object({
  addonId: z.string().uuid(),
  quantity: z.number().int().min(1).max(99).default(1),
});
export type SelfAssignAddonInput = z.infer<typeof SelfAssignAddonSchema>;

/** Registrar el cobro de un add-on desde la bandeja «Hoy». */
export const ChargeAddonSchema = z.object({
  provider: SaasPaymentProviderEnum.default('cash'),
  /** Fecha de cobro que veía la pantalla (si ya cambió, no se cobra otro mes). */
  expectedDue: z.string().datetime().optional(),
});
export type ChargeAddonInput = z.infer<typeof ChargeAddonSchema>;

/** Modo de cobro de un add-on contratado. */
export const AddonBillingModeEnum = z.enum(['manual', 'stripe']);
export type AddonBillingMode = z.infer<typeof AddonBillingModeEnum>;

/** Cambiar el modo de cobro de un add-on de un tenant (manual ↔ stripe). */
export const SetAddonBillingModeSchema = z.object({
  mode: AddonBillingModeEnum,
});
export type SetAddonBillingModeInput = z.infer<typeof SetAddonBillingModeSchema>;

/** Actualiza las notas/LTV/tags de un tenant (super admin). */
export const UpdateTenantNotesSchema = z.object({
  ltvTier: z.enum(['low', 'medium', 'high', 'enterprise']).nullable().optional(),
  strategicNotes: z.string().trim().max(5000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});
export type UpdateTenantNotesInput = z.infer<typeof UpdateTenantNotesSchema>;

// --- Correo saliente de la plataforma (Brevo / Resend) ---

/** Proveedores de correo seleccionables desde el panel del super admin. */
export const PlatformEmailProviders = ['brevo', 'resend'] as const;
export const PlatformEmailProviderEnum = z.enum(PlatformEmailProviders);
export type PlatformEmailProvider = z.infer<typeof PlatformEmailProviderEnum>;

export const UpdatePlatformEmailSettingsSchema = z.object({
  /** null = usar la variable EMAIL_PROVIDER. */
  provider: PlatformEmailProviderEnum.nullable(),
  /** Si el proveedor elegido falla, reintentar con el otro. */
  fallbackEnabled: z.boolean(),
});
export type UpdatePlatformEmailSettingsInput = z.infer<typeof UpdatePlatformEmailSettingsSchema>;

/**
 * Tipos de correo de la plataforma a los tenants, cada uno con su remitente
 * opcional (si no, el común; si no, las variables EMAIL_FROM_*). El del
 * formulario de contacto, si no tiene, usa antes el de «Mensajes del
 * administrador» (`PLATFORM_SENDER_PARENT`).
 */
export const PLATFORM_SENDER_CATEGORIES = [
  'account',
  'subscription',
  'billing',
  'admin_messages',
  'web_contact',
  'staff_notices',
] as const;
export type PlatformSenderCategory = (typeof PLATFORM_SENDER_CATEGORIES)[number];

/** Tipo del que hereda un tipo que no tiene remitente propio (antes que el común). */
export const PLATFORM_SENDER_PARENT: Partial<
  Record<PlatformSenderCategory, PlatformSenderCategory>
> = { web_contact: 'admin_messages' };

export const PLATFORM_SENDER_LABELS: Record<
  PlatformSenderCategory,
  { label: string; description: string }
> = {
  account: {
    label: 'Cuenta',
    description: 'Verificación del email, recuperar contraseña e invitaciones a usuarios.',
  },
  subscription: {
    label: 'Suscripción',
    description: 'Bienvenida y avisos de fin de la prueba gratuita.',
  },
  billing: {
    label: 'Facturación',
    description: 'Facturas de la suscripción y avisos de pago pendiente o suspensión.',
  },
  admin_messages: {
    label: 'Mensajes del administrador',
    description: 'Los emails y anuncios que envías desde este panel.',
  },
  web_contact: {
    label: 'Formulario de contacto de la web',
    description:
      'Los mensajes del formulario de trasteros.pro que te llegan a ti. Vacío = el de «Mensajes del administrador».',
  },
  staff_notices: {
    label: 'Avisos al equipo del tenant',
    description: 'Contacto nuevo, reserva online, baja, incidencia e informe mensual.',
  },
};

/**
 * Cada correo concreto de la plataforma: a qué tipo (remitente) pertenece y el
 * texto por defecto de la variable `{tipo}` del nombre del remitente
 * (p. ej. «TrasterOS · {tipo}» → «TrasterOS · Factura»).
 */
export const PLATFORM_EMAIL_KINDS = [
  'verify_email',
  'password_reset',
  'invitation',
  'welcome',
  'activation',
  'trial_ending',
  'saas_invoice',
  'payment_pending',
  'renewal_notice',
  'addon_payment',
  'price_change',
  'sepa_tier',
  'sepa_prenotice',
  'admin_message',
  'web_contact',
  'staff_notice',
  'monthly_report',
  'admin_alert',
  'product_updates_digest',
  'announcement',
  'retention',
  'nps_survey',
  'proposal',
  'sales_outreach',
  'sales_notice',
  'card_notice',
  'plan_cancelled',
  'plan_notice',
  'service_status',
] as const;
export type PlatformEmailKind = (typeof PLATFORM_EMAIL_KINDS)[number];

export const PLATFORM_EMAIL_KIND_INFO: Record<
  PlatformEmailKind,
  { category: PlatformSenderCategory; label: string; defaultTipo: string }
> = {
  verify_email: { category: 'account', label: 'Verificar email', defaultTipo: 'Verificación' },
  password_reset: {
    category: 'account',
    label: 'Recuperar contraseña',
    defaultTipo: 'Contraseña',
  },
  invitation: { category: 'account', label: 'Invitación a un usuario', defaultTipo: 'Invitación' },
  welcome: { category: 'subscription', label: 'Bienvenida', defaultTipo: 'Bienvenida' },
  activation: {
    category: 'subscription',
    label: 'Ayuda para arrancar la prueba',
    defaultTipo: 'Ayuda para arrancar',
  },
  trial_ending: {
    category: 'subscription',
    label: 'Fin de la prueba',
    defaultTipo: 'Prueba gratuita',
  },
  saas_invoice: { category: 'billing', label: 'Factura de la suscripción', defaultTipo: 'Factura' },
  payment_pending: {
    category: 'billing',
    label: 'Pago pendiente / suspensión',
    defaultTipo: 'Aviso de pago',
  },
  renewal_notice: {
    category: 'billing',
    label: 'Aviso de renovación (pago a mano)',
    defaultTipo: 'Renovación',
  },
  addon_payment: {
    category: 'billing',
    label: 'Pago de un extra que se cobra aparte',
    defaultTipo: 'Pago de un extra',
  },
  price_change: {
    category: 'subscription',
    label: 'Cambio de precio del plan o de un extra',
    defaultTipo: 'Cambio de precio',
  },
  sepa_tier: {
    category: 'subscription',
    label: 'Aviso de tramo de la domiciliación SEPA',
    defaultTipo: 'Domiciliación SEPA',
  },
  sepa_prenotice: {
    category: 'billing',
    label: 'Preaviso de domiciliación SEPA',
    defaultTipo: 'Preaviso de cargo',
  },
  admin_message: {
    category: 'admin_messages',
    label: 'Email directo del administrador',
    defaultTipo: 'Comunicado',
  },
  web_contact: {
    category: 'web_contact',
    label: 'Mensaje del formulario de contacto',
    defaultTipo: 'Contacto web',
  },
  staff_notice: {
    category: 'staff_notices',
    label: 'Contacto, reserva, baja o incidencia',
    defaultTipo: 'Aviso',
  },
  monthly_report: {
    category: 'staff_notices',
    label: 'Informe mensual',
    defaultTipo: 'Informe mensual',
  },
  admin_alert: {
    category: 'staff_notices',
    label: 'Alertas y resumen al administrador',
    defaultTipo: 'Alertas',
  },
  product_updates_digest: {
    category: 'admin_messages',
    label: 'Resumen mensual de novedades',
    defaultTipo: 'Novedades',
  },
  // Los siguientes salían antes con otro tipo: heredan su categoría para no
  // cambiar el remitente (diciembre de 2026).
  announcement: { category: 'admin_messages', label: 'Anuncio', defaultTipo: 'Comunicado' },
  retention: {
    category: 'admin_messages',
    label: 'Correo de retención',
    defaultTipo: 'Comunicado',
  },
  nps_survey: { category: 'admin_messages', label: 'Encuesta NPS', defaultTipo: 'Encuesta' },
  proposal: {
    category: 'admin_messages',
    label: 'Propuesta y sus recordatorios',
    defaultTipo: 'Propuesta',
  },
  sales_outreach: {
    category: 'web_contact',
    label: 'Correo de un comercial a un contacto',
    defaultTipo: 'Comercial',
  },
  sales_notice: {
    category: 'staff_notices',
    label: 'Aviso al comercial',
    defaultTipo: 'Aviso',
  },
  card_notice: {
    category: 'billing',
    label: 'Tarjeta que caduca o cobro con tarjeta rechazado',
    defaultTipo: 'Aviso de pago',
  },
  plan_cancelled: {
    category: 'billing',
    label: 'Baja del plan',
    defaultTipo: 'Baja del plan',
  },
  plan_notice: {
    category: 'subscription',
    label: 'Plan gratuito y prueba de una función',
    defaultTipo: 'Tu plan',
  },
  service_status: {
    category: 'admin_messages',
    label: 'Aviso de una incidencia del servicio',
    defaultTipo: 'Estado del servicio',
  },
};

/** Tipos que eran «Email directo y anuncios» (la cronología del tenant los trata como conversación). */
export const PLATFORM_ADMIN_MESSAGE_KINDS: readonly PlatformEmailKind[] = [
  'admin_message',
  'announcement',
  'retention',
  'nps_survey',
  'proposal',
];

/** Variable del nombre del remitente que se sustituye por el texto del correo. */
export const SENDER_TIPO_TOKEN = '{tipo}';

/**
 * Nombre del remitente con `{tipo}` sustituido. Con el texto vacío se quita la
 * variable y los separadores que queden sueltos («TrasterOS · {tipo}» →
 * «TrasterOS»).
 */
export function renderSenderName(template: string, tipo: string): string {
  const replaced = template.replace(/\{tipo\}/gi, tipo.trim());
  return replaced
    .replace(/\s+/g, ' ')
    .replace(/^[\s·|:\-–—,]+|[\s·|:\-–—,]+$/g, '')
    .replace(/([·|:\-–—,])\s*(?=[·|:\-–—,])/g, '')
    .trim();
}

const optionalEmail = z
  .string()
  .trim()
  .toLowerCase()
  .email('Email no válido')
  .max(254)
  .or(z.literal(''))
  .optional();

export const PlatformSenderSchema = z.object({
  /** Puede incluir `{tipo}`: se sustituye por el texto de cada correo. */
  name: z.string().trim().max(70).optional(),
  email: optionalEmail,
  replyTo: optionalEmail,
});
export type PlatformSenderInput = z.infer<typeof PlatformSenderSchema>;

export const UpdatePlatformSendersSchema = z
  .object({
    default: PlatformSenderSchema,
    account: PlatformSenderSchema.optional(),
    subscription: PlatformSenderSchema.optional(),
    billing: PlatformSenderSchema.optional(),
    admin_messages: PlatformSenderSchema.optional(),
    web_contact: PlatformSenderSchema.optional(),
    staff_notices: PlatformSenderSchema.optional(),
    /** Guardar aunque el dominio de una dirección no esté autenticado. */
    confirmUnauthenticated: z.boolean().optional(),
    /**
     * Texto de `{tipo}` por correo. `null` (o ausente) = el de por defecto;
     * `''` = vacío (la variable desaparece del nombre).
     */
    tipoLabels: z
      .object(
        Object.fromEntries(
          PLATFORM_EMAIL_KINDS.map((k) => [k, z.string().trim().max(30).nullable().optional()]),
        ) as Record<PlatformEmailKind, z.ZodOptional<z.ZodNullable<z.ZodString>>>,
      )
      .strict()
      .optional(),
  })
  .strict();
export type UpdatePlatformSendersInput = z.infer<typeof UpdatePlatformSendersSchema>;

export const SendTestEmailSchema = z.object({
  to: z.string().trim().email(),
  /** Remitente con el que sale (`default` = el común). Sin él, el de los correos de cuenta. */
  sender: z.enum(['default', ...PLATFORM_SENDER_CATEGORIES]).optional(),
  /** Solo por este proveedor, sin respaldo. Sin él, como un correo normal. */
  provider: z.enum(['brevo', 'resend']).optional(),
});
export type SendTestEmailInput = z.infer<typeof SendTestEmailSchema>;

export const UpsertSupportCannedResponseSchema = z.object({
  title: z
    .string()
    .trim()
    .min(2, 'Pon un título de al menos 2 caracteres')
    .max(100, 'El título no puede pasar de 100 caracteres'),
  body: z
    .string()
    .trim()
    .min(2, 'Escribe el texto de la respuesta')
    .max(5000, 'La respuesta no puede pasar de 5.000 caracteres'),
  theme: z.string().trim().max(60, 'El tema no puede pasar de 60 caracteres').optional(),
});
export type UpsertSupportCannedResponseInput = z.infer<typeof UpsertSupportCannedResponseSchema>;

/**
 * Enlace del pie de la web: ruta interna (`/…`, sin `//`), ancla (`#…`),
 * `https://`, `mailto:` o `tel:`. Nada de `javascript:` ni enlaces que
 * empiecen por `//` (saltarían a otro dominio).
 */
export const FooterHrefSchema = z
  .string()
  .trim()
  .min(1, 'Escribe la dirección del enlace')
  .max(300, 'La dirección es demasiado larga (300 caracteres como mucho)')
  // La barra invertida y los saltos de línea los traduce el navegador y
  // convertirían una ruta en otro dominio.
  .refine((v) => /^(\/(?!\/)|#|https:\/\/|mailto:|tel:)/.test(v) && !/[\\\p{Cc}]/u.test(v), {
    message: 'Usa una ruta (/…), un ancla (#…), https://, mailto: o tel:',
  });

/** Red social con URL https o vacía (no se muestra). */
const SocialUrlSchema = z
  .string()
  .trim()
  .max(300, 'La dirección es demasiado larga (300 caracteres como mucho)')
  .refine((v) => v === '' || v.startsWith('https://'), { message: 'Debe empezar por https://' });

export const FOOTER_SOCIAL_NETWORKS = [
  'linkedin',
  'instagram',
  'facebook',
  'x',
  'youtube',
] as const;
export type FooterSocialNetwork = (typeof FOOTER_SOCIAL_NETWORKS)[number];

export const FooterLinkSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, 'Escribe el texto del enlace')
    .max(60, 'El texto es demasiado largo (60 caracteres como mucho)'),
  href: FooterHrefSchema,
});
export const FooterColumnSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, 'Escribe el título de la columna')
    .max(40, 'El título es demasiado largo (40 caracteres como mucho)'),
  links: z.array(FooterLinkSchema).max(12, 'Como mucho 12 enlaces por columna'),
});

/** Pie de la web de TrasterOS (panel admin → Web de TrasterOS). */
export const UpdatePlatformFooterSchema = z.object({
  tagline: z.string().trim().max(300, 'Como mucho 300 caracteres'),
  email: z.string().trim().toLowerCase().email('Email no válido').or(z.literal('')),
  phone: z.string().trim().max(40, 'Como mucho 40 caracteres'),
  address: z.string().trim().max(200, 'Como mucho 200 caracteres'),
  columns: z.array(FooterColumnSchema).max(5, 'Como mucho 5 columnas'),
  social: z.object({
    linkedin: SocialUrlSchema,
    instagram: SocialUrlSchema,
    facebook: SocialUrlSchema,
    x: SocialUrlSchema,
    youtube: SocialUrlSchema,
  }),
});
export type UpdatePlatformFooterInput = z.infer<typeof UpdatePlatformFooterSchema>;

/** Pie por defecto (mientras el super admin no lo cambie). */
export const DEFAULT_PLATFORM_FOOTER: UpdatePlatformFooterInput = {
  tagline:
    'Software de gestión para self-storage, trasteros y alquileres. En la nube, en español y conforme a Veri*Factu.',
  email: 'info@trasteros.pro',
  phone: '',
  address: '',
  columns: [
    {
      title: 'Producto',
      links: [
        { label: 'Funcionalidades', href: '/funcionalidades' },
        { label: 'Facturación Veri*Factu', href: '/funcionalidades/facturacion-veri-factu' },
        {
          label: 'Cobros: SEPA, tarjeta y Bizum',
          href: '/funcionalidades/cobros-sepa-tarjeta-bizum',
        },
        { label: 'Control de accesos', href: '/funcionalidades/control-de-accesos' },
        { label: 'Reserva online', href: '/funcionalidades/reserva-online' },
        { label: 'Web y SEO local', href: '/funcionalidades/web-y-seo-local' },
        { label: 'Precios', href: '/precios' },
      ],
    },
    {
      title: 'Soluciones',
      links: [
        { label: 'Operadores de self-storage', href: '/soluciones/operadores-self-storage' },
        { label: 'Administradores de cartera', href: '/soluciones/administradores-de-trasteros' },
        { label: 'Trasteros y viviendas', href: '/soluciones/trasteros-y-viviendas' },
      ],
    },
    {
      title: 'Recursos',
      links: [
        { label: 'Blog', href: '/blog' },
        { label: 'Casos de éxito', href: '/casos-de-exito' },
        { label: 'Calculadora de rentabilidad', href: '/calculadora-rentabilidad-trasteros' },
        { label: 'Pedir una demo', href: '/#demo' },
        { label: 'Preguntas frecuentes', href: '/#faq' },
        { label: 'Contacto', href: '/#contacto' },
        { label: 'Área de clientes', href: '/portal/login' },
      ],
    },
    {
      title: 'Cuenta',
      links: [
        { label: 'Iniciar sesión', href: '/login' },
        { label: 'Probar gratis', href: '/register' },
      ],
    },
  ],
  social: { linkedin: '', instagram: '', facebook: '', x: '', youtube: '' },
};

/** SEO de la web de TrasterOS (panel admin → Web de TrasterOS). */
export const UpdatePlatformSeoSchema = z.object({
  /** Título de la portada (resultados de Google y pestaña). Vacío = el de por defecto. */
  title: z.string().trim().max(70),
  /** Descripción de la portada (el texto bajo el título en Google). Vacío = la de por defecto. */
  description: z.string().trim().max(200),
  /** Código de verificación de Google Search Console (solo el `content` de la meta). */
  googleVerification: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9_-]*$/, 'Pega solo el código (lo que va en content="…")'),
  /** Código de verificación de Bing Webmaster Tools (`msvalidate.01`). */
  bingVerification: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9_-]*$/, 'Pega solo el código (lo que va en content="…")'),
  /** ID de medición de Google Analytics 4 (G-XXXXXXX); vacío = sin analítica. */
  ga4MeasurementId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(G-[A-Z0-9]{4,15})?$/, 'Debe tener el formato G-XXXXXXX'),
  /** false = pide a los buscadores que no indexen la web (la de los tenants no cambia). */
  indexable: z.boolean(),
  /** Nombre de la empresa para los datos estructurados (Organization). */
  organizationName: z.string().trim().max(120),
});
export type UpdatePlatformSeoInput = z.infer<typeof UpdatePlatformSeoSchema>;

/**
 * Clave secreta de la API de Measurement Protocol del GA4 de trasteros.pro
 * (`sign_up` y `email_verified` se mandan desde el servidor). `''` la quita.
 */
export const SetPlatformGa4ApiSecretSchema = z.object({ secret: Ga4ApiSecretSchema });
export type SetPlatformGa4ApiSecretInput = z.infer<typeof SetPlatformGa4ApiSecretSchema>;

export const DEFAULT_PLATFORM_SEO: UpdatePlatformSeoInput = {
  title: '',
  description: '',
  googleVerification: '',
  bingVerification: '',
  ga4MeasurementId: '',
  indexable: true,
  organizationName: '',
};

// ============================================================================
// Cola de aprobación (rol soporte → super admin)
// ============================================================================

/** Acciones sobre un tenant que el rol soporte puede pedir. */
export const ApprovalActionEnum = z.enum([
  'suspend',
  'change_plan',
  'extend_trial',
  'manual_payment',
  'set_features',
  'update_tenant',
  'assign_addon',
  'remove_addon',
  'send_quote_offer',
]);
export type ApprovalAction = z.infer<typeof ApprovalActionEnum>;

/** La acción y sus datos: los mismos que pide el endpoint de cada acción. */
export const ApprovalRequestBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('suspend'), payload: SuspendTenantSchema }),
  z.object({ action: z.literal('change_plan'), payload: ChangePlanSchema }),
  z.object({ action: z.literal('extend_trial'), payload: ExtendTrialSchema }),
  z.object({ action: z.literal('manual_payment'), payload: CreateManualSaasPaymentSchema }),
  z.object({ action: z.literal('set_features'), payload: SetTenantFeaturesSchema }),
  z.object({ action: z.literal('update_tenant'), payload: AdminUpdateTenantSchema }),
  z.object({ action: z.literal('assign_addon'), payload: AssignAddonSchema }),
  z.object({
    action: z.literal('remove_addon'),
    payload: z.object({ assignmentId: z.string().uuid() }),
  }),
  // El rol soporte pide enviar la propuesta del simulador (se define más abajo).
  z.object({
    action: z.literal('send_quote_offer'),
    payload: z.lazy(() => SendAdminQuoteSchema),
  }),
]);
export type ApprovalRequestBody = z.infer<typeof ApprovalRequestBodySchema>;

export const CreateApprovalRequestSchema = z.object({
  tenantId: z.string().uuid(),
  /** Por qué hace falta (lo lee quien aprueba). */
  reason: z.string().trim().min(3).max(500),
  request: ApprovalRequestBodySchema,
});
export type CreateApprovalRequestInput = z.infer<typeof CreateApprovalRequestSchema>;

export const DecideApprovalRequestSchema = z.object({
  note: z.string().trim().max(500).optional(),
});
export type DecideApprovalRequestInput = z.infer<typeof DecideApprovalRequestSchema>;

/** Texto corto de cada acción (para listas y avisos). */
export const APPROVAL_ACTION_LABELS: Record<ApprovalAction, string> = {
  suspend: 'Suspender el tenant',
  change_plan: 'Cambiar de plan',
  extend_trial: 'Ampliar la prueba',
  manual_payment: 'Registrar un pago manual',
  set_features: 'Cambiar funciones',
  update_tenant: 'Editar datos del tenant',
  assign_addon: 'Añadir un extra',
  remove_addon: 'Quitar un extra',
  send_quote_offer: 'Enviar una propuesta de cuota',
};

/** Un usuario del tenant entra en una función que su plan no incluye. */
export const RecordFeatureInterestSchema = z.object({
  feature: z.enum(TenantFeatures),
  path: z.string().trim().max(200).optional(),
});
export type RecordFeatureInterestInput = z.infer<typeof RecordFeatureInterestSchema>;

/** Proponer un extra a un tenant por correo (con prueba gratis opcional). */
export const ProposeAddonSchema = z.object({
  addonId: z.string().uuid(),
  /** Mensaje propio que encabeza el correo (opcional). */
  message: z.string().trim().max(2000).optional(),
  /** Además, activar una prueba gratis de estos días. */
  trialDays: z.number().int().min(1).max(60).optional(),
  /** Seguimiento para llamarle a los N días (0 = sin seguimiento). */
  followupDays: z.number().int().min(0).max(60).default(7),
});
export type ProposeAddonInput = z.infer<typeof ProposeAddonSchema>;

/** Simulador de cuota: plan + extras + ciclo + cupón. */
export const AdminQuoteSchema = z.object({
  planId: z.string().uuid(),
  cycle: z.enum(['monthly', 'yearly']).default('monthly'),
  addons: z
    .array(
      z.object({
        addonId: z.string().uuid(),
        quantity: z.number().int().min(1).max(50).default(1),
      }),
    )
    .max(30)
    .default([]),
  couponCode: z.string().trim().max(60).optional(),
  /** Plan por trastero (Basic): trasteros que tendrá; sin ellos, los del cliente. */
  units: z.number().int().min(0).max(100000).optional(),
  /**
   * Clientes domiciliados (mandatos SEPA activos) con los que se calcula el
   * tramo de la domiciliación; sin ellos, los del cliente (o 0).
   */
  sepaMandates: z.number().int().min(0).max(1_000_000).optional(),
  /**
   * Tenant para el que se calcula (vista previa): sus trasteros, sus precios
   * congelados, sus extras y su cupón, lo mismo que se le enviará.
   */
  tenantId: z.string().uuid().optional(),
});
export type AdminQuoteInput = z.infer<typeof AdminQuoteSchema>;

/** Enviar la cuota simulada a un tenant como propuesta. */
export const SendAdminQuoteSchema = AdminQuoteSchema.extend({
  message: z.string().trim().max(2000).optional(),
  followupDays: z.number().int().min(0).max(60).default(7),
});
export type SendAdminQuoteInput = z.infer<typeof SendAdminQuoteSchema>;

// --- Mejoras de «Plataforma» ---

/** Responder a un mensaje del formulario de contacto. */
export const ReplyContactMessageSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(10_000),
});
export type ReplyContactMessageInput = z.infer<typeof ReplyContactMessageSchema>;

/** Nota interna y quién lleva un mensaje de contacto. */
export const UpdateContactMessageSchema = z.object({
  note: z.string().trim().max(2000).nullable().optional(),
  assignedToId: z.string().uuid().nullable().optional(),
});
export type UpdateContactMessageInput = z.infer<typeof UpdateContactMessageSchema>;

/**
 * Testimonio de un cliente en la web de TrasterOS. Solo los que da un cliente
 * real: sin ninguno, la sección no se muestra.
 */
export const PlatformTestimonialSchema = z.object({
  quote: z.string().trim().min(10).max(600),
  name: z.string().trim().min(2).max(80),
  /** Cargo (p. ej. «Gerente»). */
  role: z.string().trim().max(100).optional().or(z.literal('')),
  /** Negocio y localidad (p. ej. «Trasteros García, Valencia»). */
  business: z.string().trim().max(120).optional().or(z.literal('')),
});
export type PlatformTestimonialInput = z.infer<typeof PlatformTestimonialSchema>;

/** Textos propios de la portada de trasteros.pro (null = el de serie). */
export const PlatformHomeTextsSchema = z.object({
  heroTitle: z.string().trim().max(120).nullable(),
  heroSubtitle: z.string().trim().max(400).nullable(),
  heroNote: z.string().trim().max(160).nullable(),
  /** null = las preguntas de serie. */
  faq: z
    .array(
      z.object({
        q: z.string().trim().min(3).max(200),
        a: z.string().trim().min(3).max(1500),
      }),
    )
    .max(20)
    .nullable(),
  /** Testimonios de clientes (vacío = sin la sección). Los guardados antes no lo traen. */
  testimonials: z.array(PlatformTestimonialSchema).max(6).default([]),
});
export type PlatformHomeTextsInput = z.infer<typeof PlatformHomeTextsSchema>;

export const DEFAULT_PLATFORM_HOME_TEXTS: PlatformHomeTextsInput = {
  heroTitle: null,
  heroSubtitle: null,
  heroNote: null,
  faq: null,
  testimonials: [],
};
