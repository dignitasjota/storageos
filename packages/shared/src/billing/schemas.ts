import { z } from 'zod';

import { COMMON_PASSWORD_MESSAGE, isCommonPassword } from '../auth/common-passwords';
import { calendarDate } from '../common/calendar-date';
import { SepaReturnCodeEnum } from '../sepa/return-codes';

import { InvoiceTaxCategoryEnum, taxCategoryAllowsRate } from './tax-category';

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

const positiveDecimal = z.number({ invalid_type_error: 'Debe ser un numero' }).positive().finite();

const nonNegativeDecimal = z
  .number({ invalid_type_error: 'Debe ser un numero' })
  .nonnegative()
  .finite();

const dateOnly = calendarDate;

/** Tope de una línea: un precio o una cantidad mayores es un error de tecleo. */
export const INVOICE_LINE_MAX_PRICE = 1_000_000;
export const INVOICE_LINE_MAX_QUANTITY = 10_000;

// ============================================================================
// Enums
// ============================================================================

export const InvoiceStatusEnum = z.enum([
  'draft',
  'issued',
  'paid',
  'overdue',
  'cancelled',
  'refunded',
  'partially_refunded',
  /** Emitida y anulada con una rectificativa de abono por el total. */
  'rectified',
]);
export type InvoiceStatusValue = z.infer<typeof InvoiceStatusEnum>;

export const VerifactuModeEnum = z.enum(['verifactu', 'no_verifactu']);
export type VerifactuModeValue = z.infer<typeof VerifactuModeEnum>;

/**
 * Tipo de factura segun spec AEAT Veri*Factu. F1 = normal, F2 = simplificada
 * (post-MVP), R1-R5 = rectificativas (RD 1619/2012 art. 13).
 */
export const InvoiceTypeEnum = z.enum(['F1', 'F2', 'R1', 'R2', 'R3', 'R4', 'R5']);
export type InvoiceTypeValue = z.infer<typeof InvoiceTypeEnum>;

/**
 * Subconjunto de `InvoiceTypeEnum` con solo los codigos rectificativos. Se
 * usa en el endpoint `POST /invoices/:id/rectify` para evitar que el usuario
 * cree algo distinto a una rectificativa via ese flujo.
 */
export const RectificationTypeEnum = z.enum(['R1', 'R2', 'R3', 'R4', 'R5']);
export type RectificationTypeValue = z.infer<typeof RectificationTypeEnum>;

export const CorrectionMethodEnum = z.enum(['by_differences', 'by_substitution']);
export type CorrectionMethodValue = z.infer<typeof CorrectionMethodEnum>;

/**
 * Justificacion para superar el limite general de 400€ en factura
 * simplificada F2 (RD 1619/2012 art. 4). Con cualquiera de estas
 * justificaciones AEAT permite hasta 3000€ total.
 */
export const SimplifiedJustificationEnum = z.enum([
  'reparation',
  'transport',
  'restaurant',
  'parking',
  'other',
]);
export type SimplifiedJustificationValue = z.infer<typeof SimplifiedJustificationEnum>;

export const AeatStatusEnum = z.enum([
  'pending',
  'accepted',
  'accepted_with_warnings',
  'rejected',
  'error',
]);
export type AeatStatusValue = z.infer<typeof AeatStatusEnum>;

export const PaymentStatusEnum = z.enum([
  'pending',
  'processing',
  'succeeded',
  'failed',
  'refunded',
  'partially_refunded',
]);
export type PaymentStatusValue = z.infer<typeof PaymentStatusEnum>;

export const PaymentMethodTypeEnum = z.enum([
  'card',
  'sepa_debit',
  'bank_transfer',
  'cash',
  'other',
]);
export type PaymentMethodTypeValue = z.infer<typeof PaymentMethodTypeEnum>;

/**
 * Cómo se cobró (o se devolvió) a mano: las formas guardables más Bizum, que
 * muchos negocios reciben en su móvil sin pasar por el TPV.
 */
export const ManualPaymentMethodEnum = z.enum([
  'card',
  'sepa_debit',
  'bank_transfer',
  'cash',
  'bizum',
  'other',
]);
export type ManualPaymentMethodValue = z.infer<typeof ManualPaymentMethodEnum>;

/** Formas de pago en las que se mueve dinero (las que se registran a mano). */
export function isManualPaymentMethod(m: string): m is ManualPaymentMethodValue {
  return (ManualPaymentMethodEnum.options as readonly string[]).includes(m);
}

/**
 * Método de un pago registrado: además de los anteriores, los que crea la app
 * y no se eligen a mano: `credit_note` = compensación con una rectificativa de
 * abono, `withholding` = retención de IRPF y `deposit` = fianza retenida
 * aplicada a la factura (el dinero entró al cobrar la fianza).
 */
export type PaymentRecordMethodValue =
  | ManualPaymentMethodValue
  | 'credit_note'
  | 'withholding'
  | 'deposit';

/** Nombre de cada forma de pago en las pantallas y los listados. */
export const PAYMENT_RECORD_METHOD_LABELS: Record<PaymentRecordMethodValue, string> = {
  card: 'Tarjeta',
  sepa_debit: 'Domiciliación SEPA',
  bank_transfer: 'Transferencia',
  cash: 'Efectivo',
  bizum: 'Bizum',
  other: 'Otro',
  credit_note: 'Compensación (abono)',
  withholding: 'Retención de IRPF',
  deposit: 'Fianza aplicada',
};

/**
 * Pagos que no son dinero cobrado: compensación con abono y retención de IRPF
 * practicada por el inquilino. Fuera de caja, cobrado, reembolsos y contabilidad.
 */
export const NON_CASH_PAYMENT_METHODS = ['credit_note', 'withholding'] as const;

export const PaymentGatewayProviderEnum = z.enum(['stripe', 'gocardless', 'redsys', 'manual']);
export type PaymentGatewayProviderValue = z.infer<typeof PaymentGatewayProviderEnum>;

// ============================================================================
// Redsys (TPV bancario, pasarela alojada)
// ============================================================================

export const RedsysEnvironmentEnum = z.enum(['test', 'live']);
export type RedsysEnvironmentValue = z.infer<typeof RedsysEnvironmentEnum>;

export const GoCardlessEnvironmentEnum = z.enum(['sandbox', 'live']);
export type GoCardlessEnvironmentValue = z.infer<typeof GoCardlessEnvironmentEnum>;

export const UpdateGoCardlessSettingsSchema = z.object({
  /** Access token de GoCardless. Si se omite, se conserva el existente. */
  accessToken: z.string().trim().min(10).max(200).optional(),
  /** Secret del webhook de GoCardless. Si se omite, se conserva el existente. */
  webhookSecret: z.string().trim().min(10).max(200).optional(),
  environment: GoCardlessEnvironmentEnum.default('sandbox'),
  enabled: z.boolean(),
});
export type UpdateGoCardlessSettingsInput = z.infer<typeof UpdateGoCardlessSettingsSchema>;

/** Staff: inicia el mandato GoCardless para un inquilino. */
export const GoCardlessMandateStartSchema = z.object({
  customerId: z.string().uuid(),
});
export type GoCardlessMandateStartInput = z.infer<typeof GoCardlessMandateStartSchema>;

/** Staff: completa el mandato tras la autorización. */
export const GoCardlessMandateCompleteSchema = z.object({
  customerId: z.string().uuid(),
  billingRequestId: z.string().trim().min(1).max(100),
});
export type GoCardlessMandateCompleteInput = z.infer<typeof GoCardlessMandateCompleteSchema>;

/**
 * Portal (inquilino): inicia su mandato. `returnOrigin` = origen de la página
 * (dominio propio, subdominio o la plataforma): GoCardless vuelve ahí, donde
 * está su sesión del área de clientes.
 */
export const PortalGoCardlessMandateStartSchema = z.object({
  returnOrigin: z.string().trim().max(300).optional(),
});
export type PortalGoCardlessMandateStartInput = z.infer<typeof PortalGoCardlessMandateStartSchema>;

/** Portal (inquilino): completa su mandato (el customer sale del token). */
export const PortalGoCardlessMandateCompleteSchema = z.object({
  billingRequestId: z.string().trim().min(1).max(100),
});
export type PortalGoCardlessMandateCompleteInput = z.infer<
  typeof PortalGoCardlessMandateCompleteSchema
>;

/**
 * La clave SHA-256 del comercio de Redsys: Base64 de 24 bytes (32 caracteres).
 * Con otra cosa no se puede firmar nada y cada pago daría error.
 */
export function isValidRedsysSecretKey(raw: string): boolean {
  const s = raw.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return false;
  const body = s.replace(/=+$/, '');
  if (body.length % 4 === 1) return false;
  if (s.length !== body.length && s.length % 4 !== 0) return false;
  return Math.floor((body.length * 3) / 4) === 24;
}

export const UpdateRedsysSettingsSchema = z.object({
  /** Código de comercio (FUC): 9 cifras. */
  merchantCode: z
    .string()
    .trim()
    .regex(/^\d{9}$/, 'El código de comercio (FUC) son 9 cifras'),
  /** Terminal: de 1 a 3 cifras. */
  terminal: z
    .string()
    .trim()
    .regex(/^\d{1,3}$/, 'El terminal es un número de 1 a 3 cifras')
    .default('1'),
  /** Clave secreta del comercio. Si se omite, se conserva la existente. */
  secretKey: z
    .string()
    .trim()
    .max(200)
    .refine(isValidRedsysSecretKey, {
      message:
        'La clave SHA-256 del comercio son 32 caracteres (Base64). Cópiala entera del panel del TPV.',
    })
    .optional(),
  environment: RedsysEnvironmentEnum.default('test'),
  enabled: z.boolean(),
  /** El comercio acepta Bizum (el banco debe tenerlo activo en el TPV). */
  bizumEnabled: z.boolean().default(false),
  /** Pago por referencia (tarjeta guardada + cobro automático): lo activa el banco en el TPV. */
  cardOnFileEnabled: z.boolean().default(false),
});
export type UpdateRedsysSettingsInput = z.infer<typeof UpdateRedsysSettingsSchema>;

/**
 * «Probar TPV»: comprueba los datos del comercio sin cobrar nada. Lo que no
 * venga se toma de lo guardado (así se puede probar antes de guardar).
 */
export const TestRedsysSettingsSchema = z.object({
  merchantCode: z.string().trim().max(20).optional(),
  terminal: z.string().trim().max(3).optional(),
  secretKey: z.string().trim().max(200).optional(),
  environment: RedsysEnvironmentEnum.optional(),
});
export type TestRedsysSettingsInput = z.infer<typeof TestRedsysSettingsSchema>;

/** Método de pago a forzar en el redirect de Redsys (tarjeta o Bizum). */
export const RedsysPayMethodEnum = z.enum(['card', 'bizum']);
export type RedsysPayMethod = z.infer<typeof RedsysPayMethodEnum>;

/** Body opcional del redirect: elige tarjeta o Bizum (omitido = default del TPV). */
export const RedsysRedirectRequestSchema = z.object({
  payMethod: RedsysPayMethodEnum.optional(),
  /** Guardar la tarjeta para cobrar las próximas cuotas (pago por referencia). */
  saveCard: z.boolean().optional(),
  /** «Pagar todo» desde el portal: otras facturas del mismo inquilino en la misma orden. */
  extraInvoiceIds: z.array(z.string().uuid()).max(50).optional(),
  /** Pago de la suscripción: meses que paga de una vez (si debe varios). */
  months: z.number().int().min(1).max(12).optional(),
  /** Portal: paga solo la cuota que toca de su plan de pago. */
  installment: z.boolean().optional(),
  /**
   * Origen de la página desde la que se paga (`https://garcia.trasteros.pro`):
   * la vuelta del TPV va ahí si es de este negocio (dominio propio, subdominio
   * o la plataforma). Si no, al que le toque.
   */
  returnOrigin: z.string().trim().max(300).optional(),
  /** Idioma de la página de vuelta. */
  locale: z.enum(['es', 'en']).optional(),
});

/** Pagar lo que se debe de un extra con tarjeta o Bizum (TPV de la plataforma). */
export const AddonRedsysRedirectSchema = z.object({
  payMethod: RedsysPayMethodEnum.optional(),
});
export type AddonRedsysRedirectInput = z.infer<typeof AddonRedsysRedirectSchema>;
export type RedsysRedirectRequestInput = z.infer<typeof RedsysRedirectRequestSchema>;

/** `POST /portal/me/invoices/:id/charge`: el total pendiente o la cuota de su plan. */
export const PortalChargeInvoiceSchema = z.object({
  installment: z.boolean().optional(),
});
export type PortalChargeInvoiceInput = z.infer<typeof PortalChargeInvoiceSchema>;

export const DunningActionTypeEnum = z.enum([
  'email_reminder',
  'email_reminder_final',
  'sms_reminder',
  'late_fee',
  'access_block',
  'legal_notice',
]);
export type DunningActionTypeValue = z.infer<typeof DunningActionTypeEnum>;

export const PricingRuleScopeEnum = z.enum(['unit', 'unit_type', 'facility', 'tenant']);
export type PricingRuleScopeValue = z.infer<typeof PricingRuleScopeEnum>;

export const PricingRuleTypeEnum = z.enum([
  'seasonal',
  'occupancy_based',
  'duration_discount',
  'custom',
]);
export type PricingRuleTypeValue = z.infer<typeof PricingRuleTypeEnum>;

export const PriceModifierTypeEnum = z.enum(['percentage', 'fixed']);
export type PriceModifierTypeValue = z.infer<typeof PriceModifierTypeEnum>;

export const PromotionDiscountTypeEnum = z.enum(['percentage', 'fixed', 'free_months']);
export type PromotionDiscountTypeValue = z.infer<typeof PromotionDiscountTypeEnum>;

export const DataSubjectRequestTypeEnum = z.enum([
  'access',
  'rectification',
  'erasure',
  'portability',
  'restriction',
]);
export type DataSubjectRequestTypeValue = z.infer<typeof DataSubjectRequestTypeEnum>;

// ============================================================================
// Invoice Series
// ============================================================================

/**
 * El prefijo forma el número de la factura (`FA/2026/00001`), que va a la
 * AEAT: solo letras, números y `-`, `_`, `/` o `.` (sin espacios ni tildes).
 */
export const INVOICE_SERIES_PREFIX_PATTERN = /^[A-Za-z0-9\-_/.]+$/;

export const CreateInvoiceSeriesSchema = z.object({
  code: z.string().trim().min(1).max(20).toUpperCase(),
  name: z.string().trim().min(1).max(120),
  prefix: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .regex(
      INVOICE_SERIES_PREFIX_PATTERN,
      'Usa solo letras, números y los signos - _ / . (sin espacios ni tildes)',
    )
    .toUpperCase(),
  yearScope: z.boolean().default(true),
  facilityId: z.string().uuid().optional(),
  isDefault: z.boolean().default(false),
});
export type CreateInvoiceSeriesInput = z.infer<typeof CreateInvoiceSeriesSchema>;

/**
 * Serie que se crea al registrar un tenant (y la que propone el formulario):
 * sin ella no se emite la primera factura de una reserva online.
 */
export const DEFAULT_INVOICE_SERIES = {
  code: 'A',
  name: 'Serie principal',
  prefix: 'FA',
  yearScope: true,
  isDefault: true,
} as const;

export const UpdateInvoiceSeriesSchema = CreateInvoiceSeriesSchema.partial()
  .extend({ isActive: z.boolean().optional() })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateInvoiceSeriesInput = z.infer<typeof UpdateInvoiceSeriesSchema>;

// ============================================================================
// Invoices
// ============================================================================

export const CreateInvoiceItemSchema = z
  .object({
    description: z.string().trim().min(1).max(500),
    quantity: positiveDecimal.max(INVOICE_LINE_MAX_QUANTITY).default(1),
    unitPrice: positiveDecimal.max(INVOICE_LINE_MAX_PRICE),
    taxRate: z.number().min(0).max(100).default(21),
    /** Sin indicar: con IVA si lleva tipo, no sujeta al 0 %. */
    taxCategory: InvoiceTaxCategoryEnum.optional(),
    relatedContractId: z.string().uuid().optional(),
    relatedUnitId: z.string().uuid().optional(),
    periodStart: dateOnly.optional(),
    periodEnd: dateOnly.optional(),
  })
  .refine((it) => !it.taxCategory || taxCategoryAllowsRate(it.taxCategory, it.taxRate), {
    message: 'Una línea exenta o no sujeta va al 0 % de IVA',
    path: ['taxCategory'],
  });
export type CreateInvoiceItemInput = z.infer<typeof CreateInvoiceItemSchema>;

/**
 * Tipos de factura aceptados al CREAR via `POST /invoices`. Las
 * rectificativas (R1-R5) se emiten via endpoint dedicado
 * `POST /invoices/:id/rectify` para validar la factura original; aqui
 * solo se aceptan F1 y F2.
 */
export const CreatableInvoiceTypeEnum = z.enum(['F1', 'F2']);
export type CreatableInvoiceTypeValue = z.infer<typeof CreatableInvoiceTypeEnum>;

export const CreateInvoiceSchema = z.object({
  invoiceType: CreatableInvoiceTypeEnum.default('F1'),
  /**
   * Obligatorio en F1, opcional en F2 (factura simplificada sin
   * destinatario identificado). La validacion estricta se hace en
   * `InvoicesService.create` para devolver el codigo de error apropiado.
   */
  customerId: z.string().uuid().optional(),
  contractId: z.string().uuid().optional(),
  /**
   * Local de una factura sin contrato (con contrato, es el del contrato). Sin
   * indicar: el único local del negocio (o de quien la crea). null = de toda la
   * empresa.
   */
  facilityId: z.string().uuid().nullable().optional(),
  seriesId: z.string().uuid().optional(),
  issueDate: dateOnly.optional(),
  dueDate: dateOnly.optional(),
  periodStart: dateOnly.optional(),
  periodEnd: dateOnly.optional(),
  items: z.array(CreateInvoiceItemSchema).min(1, 'Al menos una linea'),
  /** Salen en la factura; una vez emitida ya no se cambian. */
  notes: optionalText(2000),
  /** Solo para el negocio: ni en la factura ni visibles para el inquilino. */
  internalNotes: optionalText(2000),
  verifactuMode: VerifactuModeEnum.default('verifactu'),
  /**
   * Justificacion para superar el limite general de 400€ en F2. Solo
   * tiene efecto cuando `invoiceType='F2'` y el total supera 400€.
   */
  simplifiedJustification: SimplifiedJustificationEnum.optional(),
});
export type CreateInvoiceInput = z.infer<typeof CreateInvoiceSchema>;

export const UpdateInvoiceSchema = z
  .object({
    dueDate: dateOnly.optional(),
    /** Obligatorio al cambiar el vencimiento de una factura ya emitida. */
    dueDateReason: z.string().trim().max(300).optional(),
    notes: optionalText(2000),
    internalNotes: optionalText(2000),
    items: z.array(CreateInvoiceItemSchema).min(1).optional(),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateInvoiceInput = z.infer<typeof UpdateInvoiceSchema>;

export const CancelInvoiceSchema = z.object({
  reason: optionalText(500),
  /**
   * Solo al anular un justificante de fianza: el contrato se queda además sin
   * fianza (el inquilino no la va a pagar). Si no, la fianza sigue pendiente
   * y se puede cobrar en el local.
   */
  waiveDeposit: z.boolean().optional(),
});
export type CancelInvoiceInput = z.infer<typeof CancelInvoiceSchema>;

/**
 * POST /invoices/:id/void — anular una factura emitida por error (de prueba,
 * duplicada, de una operación que no existió): se envía el registro de
 * anulación y deja de contar en libros e informes. Lo habitual, si la operación
 * existió, es rectificar.
 */
export const VoidInvoiceSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'Explica por qué se emitió por error (al menos 5 caracteres)')
    .max(500),
});
export type VoidInvoiceInput = z.infer<typeof VoidInvoiceSchema>;

/**
 * POST /billing/invoices/:id/resend-aeat — volver a enviar. Si la AEAT la
 * rechazó o la aceptó con avisos, se genera un registro de subsanación con los
 * datos corregidos; el motivo queda en el registro.
 */
export const ResendAeatSchema = z
  .object({ reason: z.string().trim().max(500).optional() })
  .default({});
export type ResendAeatInput = z.infer<typeof ResendAeatSchema>;

export const RefundInvoiceSchema = z.object({
  amount: positiveDecimal.max(10_000_000),
  reason: optionalText(500),
  /**
   * Cobros con el TPV (Redsys): la app no puede devolverlos. Con esto se
   * registra la devolución que ya se hizo en el banco.
   */
  registeredExternally: z.boolean().optional(),
  /**
   * `credit`: no sale dinero; se descuenta de su próxima factura (saldo a favor
   * en el contrato). Por defecto, por la misma vía del cobro.
   */
  method: z.enum(['original', 'credit']).optional(),
  /**
   * Dejarlo como saldo a favor aunque haya una devolución anterior de la que no
   * se sabe si se hizo (aviso leído).
   */
  ignoreUnconfirmed: z.boolean().optional(),
  /**
   * Devolver solo lo cobrado de más (un cobro duplicado o de una factura
   * anulada): no cambia el estado de la factura ni emite rectificativa.
   */
  excess: z.boolean().optional(),
  /**
   * Devolución a mano (cobros en efectivo, transferencia, Bizum o TPV del
   * local): cómo sale el dinero. Por defecto, la forma del cobro. La caja
   * descuenta las devueltas en efectivo el día en que se devuelven.
   */
  refundMethod: ManualPaymentMethodEnum.optional(),
});
export type RefundInvoiceInput = z.infer<typeof RefundInvoiceSchema>;

/** Acción en lote sobre N facturas (emitir/cobrar). Máx 200 por llamada. */
export const BulkInvoiceActionSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
});
export type BulkInvoiceActionInput = z.infer<typeof BulkInvoiceActionSchema>;

/**
 * Item de una factura rectificativa "por diferencias": el `unitPrice` puede
 * ser negativo (el usuario introduce la diferencia respecto al original; si
 * la rectificativa reduce importes, los signos seran negativos).
 */
export const RectifyInvoiceItemSchema = z
  .object({
    description: z.string().trim().min(1).max(500),
    quantity: z.number().int().positive().finite().max(INVOICE_LINE_MAX_QUANTITY).default(1),
    unitPrice: z.number().finite().min(-INVOICE_LINE_MAX_PRICE).max(INVOICE_LINE_MAX_PRICE),
    taxRate: z.number().min(0).max(100).default(21),
    /** Sin indicar: con IVA si lleva tipo, no sujeta al 0 %. */
    taxCategory: InvoiceTaxCategoryEnum.optional(),
    relatedContractId: z.string().uuid().optional(),
    relatedUnitId: z.string().uuid().optional(),
    periodStart: dateOnly.optional(),
    periodEnd: dateOnly.optional(),
  })
  .refine((it) => !it.taxCategory || taxCategoryAllowsRate(it.taxCategory, it.taxRate), {
    message: 'Una línea exenta o no sujeta va al 0 % de IVA',
    path: ['taxCategory'],
  });
export type RectifyInvoiceItemInput = z.infer<typeof RectifyInvoiceItemSchema>;

/** Enlazar la rectificativa creada en Holded (modo Holded). */
export const LinkHoldedCreditNoteSchema = z.object({
  holdedDocumentId: z.string().trim().min(1).max(100),
});
export type LinkHoldedCreditNoteInput = z.infer<typeof LinkHoldedCreditNoteSchema>;

export const RectifyInvoiceSchema = z.object({
  rectificationType: RectificationTypeEnum,
  reason: z.string().trim().min(1).max(500),
  /**
   * `by_differences` (defecto): los items son DIFERENCIAS respecto al
   * original (pueden ser negativos). El total resultante puede ser
   * positivo o negativo.
   *
   * `by_substitution`: los items representan el NUEVO total absoluto
   * que sustituye al original. Al emitir, el XML incluye un bloque
   * `<ImporteRectificacion>` con los totales originales para que AEAT
   * sepa exactamente que se sustituye.
   */
  correctionMethod: CorrectionMethodEnum.default('by_differences'),
  items: z.array(RectifyInvoiceItemSchema).min(1, 'Al menos una linea'),
  issueDate: z.string().datetime().optional(),
});
export type RectifyInvoiceInput = z.infer<typeof RectifyInvoiceSchema>;

// ============================================================================
// Payment methods + payments
// ============================================================================

export const CreateSetupIntentSchema = z.object({
  customerId: z.string().uuid(),
});
export type CreateSetupIntentInput = z.infer<typeof CreateSetupIntentSchema>;

export const RegisterPaymentMethodSchema = z.object({
  customerId: z.string().uuid(),
  type: PaymentMethodTypeEnum,
  /** En Stripe: el `payment_method` id devuelto por setupIntent. */
  gatewayToken: z.string().min(1),
  gatewayCustomerId: z.string().optional(),
  last4: z.string().length(4).optional(),
  brand: z.string().max(40).optional(),
  expMonth: z.number().int().min(1).max(12).optional(),
  expYear: z.number().int().min(2020).max(2099).optional(),
  isDefault: z.boolean().default(false),
  mandateReference: z.string().optional(),
});
export type RegisterPaymentMethodInput = z.infer<typeof RegisterPaymentMethodSchema>;

export const ChargeInvoiceSchema = z.object({
  paymentMethodId: z.string().uuid().optional(),
  /** Si no se envia importe, se cobra el total pendiente de la factura. */
  amount: positiveDecimal.optional(),
});
export type ChargeInvoiceInput = z.infer<typeof ChargeInvoiceSchema>;

export const MarkPaidManuallySchema = z.object({
  amount: positiveDecimal.max(10_000_000),
  paidAt: z.string().datetime().optional(),
  methodType: ManualPaymentMethodEnum.default('cash'),
  notes: optionalText(500),
  /**
   * Marca explícita "voy a pagar de otra forma": permite registrar el pago a
   * mano aunque haya un adeudo SEPA/tarjeta en curso sobre la factura (evita el
   * doble cobro accidental; hay que confirmarlo conscientemente).
   */
  overridePaymentInFlight: z.boolean().optional(),
  /**
   * Registra también, con la misma forma de pago, la fianza pendiente que va
   * con esta factura (primer pago de un contrato): un solo cobro.
   */
  includeBundledDeposit: z.boolean().optional(),
});

/**
 * Lo que admite el registro de un cobro desde dentro de la app. Estas dos
 * marcas no las puede mandar nadie desde fuera: no están en el esquema.
 */
export type MarkPaidManuallyInput = Omit<z.infer<typeof MarkPaidManuallySchema>, 'methodType'> & {
  /** `deposit` solo lo usa la app al aplicar la fianza retenida. */
  methodType: ManualPaymentMethodValue | 'deposit';
  /**
   * Pago parcial por una vía que no es efectivo: cobros bancarios REALES ya
   * confirmados (conciliación N43, remesa SEPA) por menos de lo pendiente.
   */
  allowPartialNonCash?: boolean;
  /**
   * Dinero que YA entró por otra vía (confirmar la remesa, conciliación N43,
   * Redsys) aunque la factura esté en una remesa SEPA sin confirmar.
   */
  allowInSepaRemittance?: boolean;
};

// ============================================================================
// Pricing rules
// ============================================================================

export const CreatePricingRuleSchema = z.object({
  name: z.string().trim().min(1).max(120),
  scope: PricingRuleScopeEnum,
  targetId: z.string().uuid().optional(),
  ruleType: PricingRuleTypeEnum,
  conditions: z.record(z.unknown()).default({}),
  modifierType: PriceModifierTypeEnum,
  modifierValue: z.number().finite(),
  validFrom: z.string().datetime().optional(),
  validUntil: z.string().datetime().optional(),
  priority: z.number().int().min(0).max(1000).default(0),
});
export type CreatePricingRuleInput = z.infer<typeof CreatePricingRuleSchema>;

// ============================================================================
// Promotions
// ============================================================================

const promotionCodeField = z
  .string()
  .trim()
  .toUpperCase()
  .min(3)
  .max(40)
  .regex(/^[A-Z0-9_-]+$/, 'Solo letras, números, guion y guion bajo');

interface PromotionRuleFields {
  discountType?: string | undefined;
  discountValue?: number | undefined;
  durationMonths?: number | null | undefined;
  validFrom?: string | null | undefined;
  validUntil?: string | null | undefined;
}

/** Reglas que cruzan campos de una promoción (al crearla y sobre el resultado al cambiarla). */
export function promotionRuleIssues(v: PromotionRuleFields): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  if (v.discountType === 'percentage' && v.discountValue !== undefined && v.discountValue > 100) {
    issues.push({ path: 'discountValue', message: 'El porcentaje no puede superar 100' });
  }
  if (
    v.discountType === 'free_months' &&
    v.discountValue !== undefined &&
    !Number.isInteger(v.discountValue)
  ) {
    issues.push({ path: 'discountValue', message: 'Los meses gratis deben ser un número entero' });
  }
  if (v.validFrom && v.validUntil && new Date(v.validFrom) >= new Date(v.validUntil)) {
    issues.push({
      path: 'validUntil',
      message: 'La fecha de fin debe ser posterior a la de inicio',
    });
  }
  if (v.discountType === 'free_months' && v.durationMonths) {
    issues.push({
      path: 'durationMonths',
      message: 'Los meses gratis ya tienen su duración: deja la duración vacía',
    });
  }
  return issues;
}

/** Condiciones de una promoción (las mismas que las de un cupón). */
const promotionConditions = {
  /** Meses que dura el descuento; null = todo el contrato. */
  durationMonths: z.number().int().min(1).max(36).nullable(),
  unitTypeIds: z.array(z.string().uuid()).max(100),
  facilityIds: z.array(z.string().uuid()).max(100),
  newCustomersOnly: z.boolean(),
  oncePerCustomer: z.boolean(),
};

export const CreatePromotionSchema = z
  .object({
    code: promotionCodeField,
    name: z.string().trim().min(1).max(120),
    discountType: PromotionDiscountTypeEnum,
    discountValue: positiveDecimal,
    appliesTo: z.record(z.unknown()).default({}),
    maxUses: z.number().int().positive().optional(),
    validFrom: z.string().datetime({ offset: true }).optional(),
    validUntil: z.string().datetime({ offset: true }).optional(),
    isActive: z.boolean().default(true),
    /** Se anuncia en la web pública y su código vale en la reserva online. */
    announceOnWeb: z.boolean().default(false),
    durationMonths: promotionConditions.durationMonths.default(null),
    unitTypeIds: promotionConditions.unitTypeIds.default([]),
    facilityIds: promotionConditions.facilityIds.default([]),
    newCustomersOnly: promotionConditions.newCustomersOnly.default(false),
    oncePerCustomer: promotionConditions.oncePerCustomer.default(false),
  })
  .superRefine((v, ctx) => {
    for (const issue of promotionRuleIssues(v)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message, path: [issue.path] });
    }
  });
export type CreatePromotionInput = z.infer<typeof CreatePromotionSchema>;

/** Las reglas que cruzan campos se comprueban en el servidor sobre el resultado. */
export const UpdatePromotionSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  discountType: PromotionDiscountTypeEnum.optional(),
  discountValue: positiveDecimal.optional(),
  appliesTo: z.record(z.unknown()).optional(),
  maxUses: z.number().int().positive().nullable().optional(),
  validFrom: z.string().datetime({ offset: true }).nullable().optional(),
  validUntil: z.string().datetime({ offset: true }).nullable().optional(),
  isActive: z.boolean().optional(),
  announceOnWeb: z.boolean().optional(),
  durationMonths: promotionConditions.durationMonths.optional(),
  unitTypeIds: promotionConditions.unitTypeIds.optional(),
  facilityIds: promotionConditions.facilityIds.optional(),
  newCustomersOnly: promotionConditions.newCustomersOnly.optional(),
  oncePerCustomer: promotionConditions.oncePerCustomer.optional(),
});
export type UpdatePromotionInput = z.infer<typeof UpdatePromotionSchema>;

/** Previsualiza el descuento de un código sobre un precio mensual dado. */
export const ValidatePromotionSchema = z.object({
  code: z.string().trim().toUpperCase().min(1).max(40),
  monthlyPrice: z.number().nonnegative(),
  /** Trastero a contratar: una oferta de trastero solo vale para el suyo. */
  unitId: z.string().uuid().optional(),
  /** Cada cuántos meses se factura: los meses gratis no valen con prepago. */
  billingIntervalMonths: z.number().int().min(1).max(12).optional(),
  /** Para «solo clientes nuevos» y «un uso por cliente». */
  customerId: z.string().uuid().optional(),
});
export type ValidatePromotionInput = z.infer<typeof ValidatePromotionSchema>;

// ============================================================================
// RGPD
// ============================================================================

/** Días como mucho que puede llevar recibida una solicitud al darla de alta. */
export const DATA_SUBJECT_REQUEST_MAX_BACKDATE_DAYS = 30;

export const CreateDataSubjectRequestSchema = z.object({
  customerId: z.string().uuid().optional(),
  email: z.string().trim().toLowerCase().email(),
  requestType: DataSubjectRequestTypeEnum,
  notes: optionalText(2000),
  /**
   * Día en que llegó (AAAA-MM-DD, en la hora del negocio). No futura y, como
   * mucho, de hace 30 días. El plazo de un mes cuenta desde ella.
   */
  receivedAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha no válida')
    .optional(),
});
export type CreateDataSubjectRequestInput = z.infer<typeof CreateDataSubjectRequestSchema>;

/** PATCH /rgpd/requests/:id — avanzar o cerrar una solicitud. */
export const UpdateDataSubjectRequestSchema = z
  .object({
    status: z.enum(['open', 'in_progress', 'fulfilled', 'denied']),
    notes: optionalText(2000),
    /** Obligatorio al denegarla: se le comunica al interesado. */
    rejectionReason: z.string().trim().max(1000).optional(),
  })
  .refine((v) => v.status !== 'denied' || (v.rejectionReason?.trim().length ?? 0) >= 3, {
    message: 'Explica por qué se deniega la solicitud.',
    path: ['rejectionReason'],
  });
export type UpdateDataSubjectRequestInput = z.infer<typeof UpdateDataSubjectRequestSchema>;

// ============================================================================
// Customer portal magic link
// ============================================================================

export const PortalRequestMagicLinkSchema = z.object({
  tenantSlug: z.string().trim().toLowerCase().min(3).max(63),
  email: z.string().trim().toLowerCase().email().max(320),
});
export type PortalRequestMagicLinkInput = z.infer<typeof PortalRequestMagicLinkSchema>;

/**
 * El portal abierto como app instalada (pantalla de inicio) pide una sesión
 * larga: 30 días, renovada cada vez que se abre. En el navegador, 48 h.
 */
export const PORTAL_APP_SESSION_DAYS = 30;
const installedApp = z.boolean().optional();

export const PortalConsumeMagicLinkSchema = z.object({
  token: z.string().regex(/^[0-9a-f]{16,64}\.[A-Za-z0-9_-]{20,}$/, 'Token invalido'),
  installedApp,
});
export type PortalConsumeMagicLinkInput = z.infer<typeof PortalConsumeMagicLinkSchema>;

/**
 * Login del inquilino por email + contraseña (alternativa opt-in al magic link).
 * El inquilino fija su contraseña él mismo desde el portal (`PortalSetPassword`).
 */
export const PortalLoginPasswordSchema = z.object({
  tenantSlug: z.string().trim().toLowerCase().min(3).max(63),
  email: z.string().trim().toLowerCase().email().max(320),
  password: z.string().min(1).max(200),
  installedApp,
});
export type PortalLoginPasswordInput = z.infer<typeof PortalLoginPasswordSchema>;

/** El inquilino fija/cambia su contraseña de portal (requiere sesión activa). */
export const PortalSetPasswordSchema = z.object({
  password: z
    .string()
    .min(8, 'Mínimo 8 caracteres')
    .max(200)
    .refine((value) => !isCommonPassword(value), COMMON_PASSWORD_MESSAGE),
  /** Obligatoria si ya tiene contraseña (cambiarla, no crearla). */
  currentPassword: z.string().max(200).optional(),
  /** Código enviado al email de la ficha: obligatorio para la primera. */
  code: z.string().trim().max(20).optional(),
  installedApp,
});
export type PortalSetPasswordInput = z.infer<typeof PortalSetPasswordSchema>;

/** Restablecer la contraseña con el token del email (auto-login al terminar). */
export const PortalResetPasswordSchema = z.object({
  token: z.string().regex(/^[0-9a-f]{16,64}\.[A-Za-z0-9_-]{20,}$/, 'Token invalido'),
  password: z
    .string()
    .min(8, 'Mínimo 8 caracteres')
    .max(200)
    .refine((value) => !isCommonPassword(value), COMMON_PASSWORD_MESSAGE),
  installedApp,
});
export type PortalResetPasswordInput = z.infer<typeof PortalResetPasswordSchema>;

/** Renovar la sesión del portal (la app instalada lo hace cada vez que se abre). */
export const PortalRenewSessionSchema = z.object({ installedApp });
export type PortalRenewSessionInput = z.infer<typeof PortalRenewSessionSchema>;

/**
 * Registro de payment method desde el portal del inquilino. A diferencia
 * de `RegisterPaymentMethodSchema` (staff), NO acepta `customerId` ni
 * `type`: el customer sale del JWT de portal y el tipo real lo deriva el
 * backend del gateway.
 */
export const PortalRegisterPaymentMethodSchema = z.object({
  gatewayToken: z.string().min(1),
  gatewayCustomerId: z.string().optional(),
});
export type PortalRegisterPaymentMethodInput = z.infer<typeof PortalRegisterPaymentMethodSchema>;

// Re-utilizado del shared/customers
export { nonNegativeDecimal };

/**
 * Oferta para un trastero concreto (la crea el staff a mano, normalmente para
 * uno que lleva tiempo libre): N meses gratis, un solo uso y caducidad.
 */
export const CreateUnitOfferSchema = z.object({
  unitId: z.string().uuid(),
  freeMonths: z.number().int().min(1).max(6),
  validDays: z.number().int().min(1).max(180).default(30),
});
export type CreateUnitOfferInput = z.infer<typeof CreateUnitOfferSchema>;

/**
 * Un cobro por banco (transferencia o domiciliación) que el banco devolvió, sin
 * fichero N43: vuelve a quedar pendiente y cuenta como recibo devuelto.
 */
export const MarkPaymentReturnedSchema = z.object({
  /** Código de devolución SEPA (AM04, MD06…). */
  returnCode: SepaReturnCodeEnum.optional(),
  /** Lo que dice el banco, si no hay código. */
  reason: z.string().trim().max(200).optional(),
  /** Día en que el banco lo devolvió; por defecto hoy. */
  returnedOn: dateOnly.optional(),
});
export type MarkPaymentReturnedInput = z.infer<typeof MarkPaymentReturnedSchema>;

/** Gastos por un recibo devuelto (los que fija la plantilla del contrato). */
export const ApplyReturnFeeSchema = z.object({
  /** El cobro devuelto o el adeudo rechazado. */
  sourceId: z.string().uuid(),
});
export type ApplyReturnFeeInput = z.infer<typeof ApplyReturnFeeSchema>;
