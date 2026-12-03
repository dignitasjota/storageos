import { z } from 'zod';

import {
  creditorIdSchema,
  SepaBicSchema,
  SepaIbanSchema,
  SignSepaMandateSchema,
  type SepaMandateParty,
  type SepaMandateSignatureStatus,
} from '../sepa';

/**
 * Cobro de la cuota de suscripción SaaS por domiciliación SEPA directa
 * (deudor = el TENANT, acreedor = la plataforma). Espejo de `../sepa`
 * (tenant→inquilino) pero a nivel plataforma (plataforma→tenant); reutiliza
 * las mismas reglas de validación de IBAN/BIC/fecha.
 */

// Mismas reglas que el SEPA de los tenants: IBAN de un país SEPA y BIC con el
// patrón del esquema ISO (uno que no lo cumpla invalida el fichero entero).
const ibanSchema = SepaIbanSchema;
const bicSchema = SepaBicSchema;

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD');

// ---------------------------------------------------------------------------
// Settings del acreedor (la plataforma; singleton, no por tenant)
// ---------------------------------------------------------------------------

export const UpdatePlatformSepaSettingsSchema = z.object({
  creditorName: z.string().trim().min(2).max(140),
  /** Identificador del acreedor SEPA de la plataforma (p.ej. ES12ZZZ+NIF). */
  creditorId: creditorIdSchema,
  /** Opcional al actualizar: si se omite, se conserva el IBAN ya guardado. */
  creditorIban: ibanSchema.optional(),
  creditorBic: bicSchema,
  enabled: z.boolean().default(false),
  /** Domicilio del acreedor (sale en el mandato que firman los tenants). */
  creditorAddress: z.string().trim().max(140).optional(),
  creditorPostalCode: z.string().trim().max(16).optional(),
  creditorCity: z.string().trim().max(70).optional(),
  creditorCountry: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  /** Preaviso de cada cargo pactado en el mandato (5 días por defecto). */
  prenoticeDays: z.number().int().min(1).max(30).optional(),
  /** Preparar la remesa sola antes del vencimiento (queda sin confirmar). */
  autoPrepare: z.boolean().optional(),
  /**
   * Confirma desactivar la domiciliación con tenants domiciliados: pasan a pago
   * manual y reciben un correo. Sin ella, la desactivación responde 409 con la
   * lista de tenants afectados.
   */
  confirmDisable: z.boolean().optional(),
});
export type UpdatePlatformSepaSettingsInput = z.infer<typeof UpdatePlatformSepaSettingsSchema>;

export interface PlatformSepaSettingsDto {
  configured: boolean;
  creditorName: string;
  creditorId: string;
  creditorIbanLast4: string | null;
  creditorBic: string | null;
  enabled: boolean;
  creditorAddress: string | null;
  creditorPostalCode: string | null;
  creditorCity: string | null;
  creditorCountry: string;
  prenoticeDays: number;
  autoPrepare: boolean;
  /** El IBAN guardado no se puede descifrar: hay que volver a escribirlo. */
  ibanUnreadable?: boolean;
  /** Tenants con la cuota domiciliada ahora mismo. */
  sepaTenants: { tenantId: string; tenantName: string }[];
  /** Mandatos firmados que impiden cambiar el identificador del acreedor. */
  lockingMandates: number;
  /** Cuotas domiciliadas vencidas que esperan remesa. */
  awaitingRemittance: number;
  /** Adeudos en remesas generadas sin confirmar. */
  pendingDebits: number;
}

/** Desactivar con tenants domiciliados: lo que respondería el 409. */
export interface PlatformSepaDisableConflictDto {
  code: 'sepa_tenants_affected';
  tenants: { tenantId: string; tenantName: string }[];
}

// ---------------------------------------------------------------------------
// Mandato (deudor = el tenant; autoservicio, nunca lo crea el admin)
// ---------------------------------------------------------------------------

/**
 * El tenant da su IBAN y firma la orden de domiciliación (firma dibujada o
 * escrita, con constancia), como exige el contrato de adeudos del banco.
 */
export const CreatePlatformSepaMandateSchema = z
  .object({
    iban: ibanSchema,
    bic: bicSchema,
  })
  .and(SignSepaMandateSchema);
export type CreatePlatformSepaMandateInput = z.infer<typeof CreatePlatformSepaMandateSchema>;

/** Lo que necesita la pantalla del tenant para mostrar la orden antes de firmarla. */
export interface PlatformSepaMandateTermsDto {
  available: boolean;
  /**
   * Por qué no se puede firmar: la plataforma no domicilia ahora mismo, o la
   * cuenta está dada de baja.
   */
  unavailableReason?: 'disabled' | 'tenant_cancelled' | null;
  /** Hay un adeudo en una remesa sin confirmar: no se puede cambiar de cuenta ni cancelar. */
  pendingDebit?: boolean;
  creditor: (SepaMandateParty & { creditorId: string }) | null;
  prenoticeDays: number;
  /** Datos fiscales del tenant para rellenar el deudor. */
  debtor: SepaMandateParty;
}

export interface PlatformSepaMandateDto {
  id: string;
  tenantId: string;
  reference: string;
  ibanLast4: string;
  bic: string | null;
  signedAt: string;
  sequenceType: 'FRST' | 'RCUR';
  status: 'active' | 'cancelled' | 'expired';
  lastCollectedAt: string | null;
  expiresOn: string;
  signatureStatus: SepaMandateSignatureStatus;
  /** Titular de la cuenta que firmó la orden. */
  signedByName: string | null;
  signedAtTimestamp: string | null;
  createdAt: string;
  /** Cuándo y quién lo canceló (tenant, admin o system). */
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  /** Se puede descargar el PDF (firmado en la app y con su texto). */
  hasDocument?: boolean;
  /**
   * Tenant anonimizado: la prueba del mandato se conserva, sin enseñarla, hasta
   * este día (14 meses tras el último adeudo o la anonimización). Solo un
   * superadmin la descarga, con motivo. `evidencePurgedAt` si ya se borró.
   */
  evidenceRetainedUntil?: string | null;
  evidencePurgedAt?: string | null;
}

/** Super admin: cancelar el mandato de un tenant (pasa a pago manual en el mismo paso). */
export const AdminCancelPlatformSepaMandateSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});
export type AdminCancelPlatformSepaMandateInput = z.infer<
  typeof AdminCancelPlatformSepaMandateSchema
>;

/** Fila de la lista de mandatos de la pantalla «Cuenta SEPA». */
export interface PlatformSepaMandateRowDto extends PlatformSepaMandateDto {
  tenantName: string;
  tenantSlug: string;
  /** Modo de cobro de la suscripción (manual, sepa, stripe, redsys). */
  billingMode: string | null;
  /** Firmado pero la cuota no se domicilia (aún en pago manual). */
  signedButNotSepa: boolean;
  /** Adeudo en una remesa generada sin confirmar. */
  pendingDebit: boolean;
  /** Fuera de las remesas tras dos devoluciones seguidas. */
  excludedFromRemittances: boolean;
  /** El tenant está dado de baja: no se le domicilia. */
  tenantCancelled?: boolean;
}

// ---------------------------------------------------------------------------
// Remesas (una línea por tenant+periodo, no por factura)
// ---------------------------------------------------------------------------

export const CreatePlatformSepaRemittanceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  /** Fecha de cobro (YYYY-MM-DD). */
  collectionDate: dateOnly,
  /** Tenants a incluir; si se omite, se incluyen todos los elegibles. */
  tenantIds: z.array(z.string().uuid()).optional(),
});
export type CreatePlatformSepaRemittanceInput = z.infer<typeof CreatePlatformSepaRemittanceSchema>;

/** Una cuota de un adeudo: fecha en que vencía e importe (con el cupón, si le toca). */
export interface PlatformSepaInstallmentDto {
  date: string;
  amount: number;
  discount: number;
}

/** Máximo de cuotas vencidas que se domicilian juntas en un adeudo. */
export const PLATFORM_SEPA_MAX_PERIODS_PER_DEBIT = 3;

export interface PlatformSepaEligibleTenantDto {
  tenantId: string;
  tenantName: string;
  periodCovered: string;
  amount: number;
  mandateReference: string;
  ibanLast4: string;
  sequenceType: 'FRST' | 'RCUR';
  /** Cuotas que cubre (las vencidas van juntas, tope 3). */
  periods: number;
  installments: PlatformSepaInstallmentDto[];
  /** Es el reintento tras una devolución. */
  retry: boolean;
}

/** Por qué un tenant domiciliado no entra en la remesa. */
export type PlatformSepaExcludedReason =
  | 'suspended'
  | 'payment_promise'
  | 'cancel_scheduled'
  | 'excluded_after_bounces'
  | 'zero_amount'
  | 'in_other_remittance';

export const PLATFORM_SEPA_EXCLUDED_REASON_LABELS: Record<PlatformSepaExcludedReason, string> = {
  suspended: 'Suspendido',
  payment_promise: 'Tiene una promesa de pago vigente',
  cancel_scheduled: 'Se da de baja antes de esa cuota',
  excluded_after_bounces: 'Fuera de las remesas tras dos devoluciones seguidas',
  zero_amount: 'Cuota de 0 € (cupón): se salda sola, sin adeudo',
  in_other_remittance: 'Ya va en otra remesa sin confirmar',
};

export interface PlatformSepaRemittancePreviewDto {
  eligible: PlatformSepaEligibleTenantDto[];
  total: number;
  /** Tenants en modo 'sepa' sin mandato activo y firmado (no se pueden incluir). */
  withoutMandate: {
    tenantId: string;
    tenantName: string;
    pendingSignature?: boolean;
    expiredMandate?: boolean;
  }[];
  /** Domiciliados que no entran en esta remesa y por qué. */
  excluded: { tenantId: string; tenantName: string; reason: PlatformSepaExcludedReason }[];
  /** Preaviso pactado: la fecha de cobro tiene que ser al menos hoy + estos días. */
  prenoticeDays: number;
  /** Primera fecha de cobro posible. */
  earliestCollectionDate: string;
}

export interface PlatformSepaRemittanceItemDto {
  id: string;
  tenantId: string;
  tenantName: string;
  amount: number;
  periodCovered: string;
  itemStatus: 'pending' | 'collected' | 'bounced' | 'cancelled';
  bouncedAt: string | null;
  bounceReason: string | null;
  /** Por qué se quitó de la remesa (null si no se quitó). */
  removedReason: string | null;
  endToEndId: string;
  mandateReference: string;
  ibanLast4: string;
  sequenceType: 'FRST' | 'RCUR';
  periods: number;
  installments: PlatformSepaInstallmentDto[];
  /** Preaviso del cargo: sent | failed | no_email; null = aún sin enviar. */
  prenoticeStatus: 'sent' | 'failed' | 'no_email' | null;
  prenoticeSentAt: string | null;
  prenoticeRecipients: string | null;
}

export interface PlatformSepaRemittanceDto {
  id: string;
  name: string;
  messageId: string;
  collectionDate: string;
  status: 'generated' | 'confirmed' | 'cancelled';
  itemCount: number;
  total: number;
  createdAt: string;
  confirmedAt: string | null;
  /** true si `PlatformSepaSettings` cambió después de generar el XML — el
   * creditor embebido en el XML puede estar desactualizado. */
  creditorMayBeStale?: boolean;
  /** Items sin resolver (con la remesa confirmada: confirmación cortada a medias). */
  pendingCount: number;
  /** Adeudos cobrados y devueltos por el banco. */
  collectedCount: number;
  bouncedCount: number;
  /** La preparó la plataforma sola (sin un super admin). */
  automatic: boolean;
  /** Se quitó algún adeudo después de generarla: el fichero cambió (otro MsgId). */
  fileChangedAt: string | null;
  /** Adeudos quitados de la remesa (baja, cambio de forma de pago…). */
  removedCount: number;
  /** Adeudos que no se registraron al confirmar porque ya no procedían. */
  skipped?: { itemId: string; tenantName: string; reason: string }[];
  items?: PlatformSepaRemittanceItemDto[];
}

/** Confirmar el cobro: los adeudos que el banco rechazó no se registran. */
export const ConfirmPlatformSepaRemittanceSchema = z.object({
  rejectedItemIds: z.array(z.string().uuid()).max(500).optional(),
});
export type ConfirmPlatformSepaRemittanceInput = z.infer<
  typeof ConfirmPlatformSepaRemittanceSchema
>;

/** Quitar un adeudo de una remesa sin confirmar (se regenera el fichero). */
export const RemovePlatformSepaRemittanceItemSchema = z.object({
  reason: z.string().trim().min(3).max(300),
});
export type RemovePlatformSepaRemittanceItemInput = z.infer<
  typeof RemovePlatformSepaRemittanceItemSchema
>;

/** Marca un item de remesa como devuelto por el banco (Fase 3). */
export const BouncePlatformSepaRemittanceItemSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
export type BouncePlatformSepaRemittanceItemInput = z.infer<
  typeof BouncePlatformSepaRemittanceItemSchema
>;
