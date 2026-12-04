import { z } from 'zod';

import { calendarDate } from '../common/calendar-date';
import { SignatureImageSchema } from '../common/signature-image';
import { FirstPaymentMonthsSchema } from '../coupons';
import { MESSAGE_MAX_ATTACHMENTS, MessageAttachmentSchema } from '../messages';

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

const phoneSchema = z
  .string()
  .trim()
  .max(40)
  .regex(/^[+\d\s().-]+$/, 'Telefono no valido')
  .optional()
  .or(z.literal(''));

export const CustomerTypeEnum = z.enum(['individual', 'business']);
export type CustomerTypeValue = z.infer<typeof CustomerTypeEnum>;

// ============================================================================
// Customers
// ============================================================================

const customerBase = {
  customerType: CustomerTypeEnum.default('individual'),
  firstName: optionalText(100),
  lastName: optionalText(120),
  companyName: optionalText(200),
  documentType: optionalText(30),
  documentNumber: optionalText(40),
  email: z.string().trim().toLowerCase().email().optional().or(z.literal('')),
  phone: phoneSchema,
  address: optionalText(300),
  city: optionalText(120),
  postalCode: optionalText(20),
  country: z.string().trim().length(2).toUpperCase().default('ES'),
  emergencyContactName: optionalText(120),
  emergencyContactPhone: phoneSchema,
  notes: optionalText(2000),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  /** Sin fianza: sus contratos nuevos salen con fianza 0. */
  depositExempt: z.boolean().optional(),
  /** Empresas: a dónde van las facturas si no es el email de contacto. */
  billingEmail: z.string().trim().toLowerCase().email().optional().or(z.literal('')),
  /** Días para pagar sus facturas; null = los del negocio. */
  invoiceDueDays: z.number().int().min(0).max(120).nullable().optional(),
};

export const CreateCustomerSchema = z
  .object({
    ...customerBase,
    /**
     * Código de referido (del referidor) introducido al darse de alta. Si el
     * programa está activo y el código existe, se registra el referido.
     * Best-effort: un código inválido no bloquea el alta.
     */
    referralCode: z.string().trim().toUpperCase().max(32).optional(),
  })
  .refine(
    (v) =>
      v.customerType === 'business'
        ? !!v.companyName?.trim()
        : !!v.firstName?.trim() && !!v.lastName?.trim(),
    {
      message: 'Individuales requieren nombre y apellidos; empresas requieren nombre de empresa',
      path: ['customerType'],
    },
  );
export type CreateCustomerInput = z.infer<typeof CreateCustomerSchema>;

export const UpdateCustomerSchema = z
  .object(customerBase)
  .partial()
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateCustomerInput = z.infer<typeof UpdateCustomerSchema>;

/** Enviar el acceso al portal a varios inquilinos. */
export const BulkPortalAccessSchema = z.object({
  customerIds: z.array(z.string().uuid()).min(1).max(100),
});
export type BulkPortalAccessInput = z.infer<typeof BulkPortalAccessSchema>;

/**
 * Comunicaciones comerciales de un cliente. `subscribed: false` = se da de baja.
 * Volver a darle de alta solo si el cliente lo pide (consentimiento).
 */
export const SetMarketingPreferenceSchema = z.object({ subscribed: z.boolean() });
export type SetMarketingPreferenceInput = z.infer<typeof SetMarketingPreferenceSchema>;

export const SetKycVerifiedSchema = z.object({
  verified: z.boolean(),
  notes: optionalText(500),
});
export type SetKycVerifiedInput = z.infer<typeof SetKycVerifiedSchema>;

// ============================================================================
// Customer documents
// ============================================================================

export const CustomerDocumentTypeEnum = z.enum([
  'id_front',
  'id_back',
  'proof_of_address',
  'other',
]);
export type CustomerDocumentTypeValue = z.infer<typeof CustomerDocumentTypeEnum>;

export const RequestCustomerDocumentUploadSchema = z.object({
  type: CustomerDocumentTypeEnum,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(10 * 1024 * 1024, 'Maximo 10 MB'),
  fileName: z.string().trim().min(1).max(200),
});
export type RequestCustomerDocumentUploadInput = z.infer<
  typeof RequestCustomerDocumentUploadSchema
>;

export const RegisterCustomerDocumentSchema = z.object({
  type: CustomerDocumentTypeEnum,
  fileUrl: z.string().url(),
  fileName: z.string().trim().min(1).max(200),
  // Mismo whitelist que `RequestCustomerDocumentUploadSchema` — antes era
  // `z.string()` libre, sin relación con lo que de verdad se validaba al
  // pedir la URL de subida.
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']),
  fileSize: z.number().int().positive(),
  expiresAt: z.string().datetime().optional(),
});
export type RegisterCustomerDocumentInput = z.infer<typeof RegisterCustomerDocumentSchema>;

// ============================================================================
// Fotos de inspección (estado del trastero en check-in y check-out)
// ============================================================================

export const InspectionKindEnum = z.enum(['checkin', 'checkout']);
export type InspectionKindValue = z.infer<typeof InspectionKindEnum>;

export const RequestInspectionPhotoUploadSchema = z.object({
  kind: InspectionKindEnum,
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  fileName: z.string().trim().min(1).max(200),
});
export type RequestInspectionPhotoUploadInput = z.infer<typeof RequestInspectionPhotoUploadSchema>;

export const RegisterInspectionPhotoSchema = z.object({
  kind: InspectionKindEnum,
  key: z.string().trim().min(1).max(500),
  note: z.string().trim().max(500).optional().or(z.literal('')),
});
export type RegisterInspectionPhotoInput = z.infer<typeof RegisterInspectionPhotoSchema>;

// ============================================================================
// Contracts
// ============================================================================

export const ContractStatusEnum = z.enum(['draft', 'active', 'ending', 'ended', 'cancelled']);
export type ContractStatusValue = z.infer<typeof ContractStatusEnum>;

export const ContractBillingCycleEnum = z.enum(['monthly', 'weekly', 'daily']);
export type ContractBillingCycleValue = z.infer<typeof ContractBillingCycleEnum>;

export const ContractDepositStatusEnum = z.enum(['none', 'held', 'returned', 'partially_returned']);
export type ContractDepositStatusValue = z.infer<typeof ContractDepositStatusEnum>;

export const ContractEventTypeEnum = z.enum([
  'created',
  'signed',
  'price_changed',
  'unit_changed',
  'paused',
  'resumed',
  'ending_requested',
  'ended',
  'cancelled',
  'note_added',
]);
export type ContractEventTypeValue = z.infer<typeof ContractEventTypeEnum>;

const positiveDecimal = z.number({ invalid_type_error: 'Debe ser un numero' }).positive().finite();
const nonNegativeDecimal = z
  .number({ invalid_type_error: 'Debe ser un numero' })
  .nonnegative()
  .finite();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD');

export const DepositPaymentMethodEnum = z.enum(['online', 'cash']);
export type DepositPaymentMethodValue = z.infer<typeof DepositPaymentMethodEnum>;

/** Reserva online: el inquilino elige antes de firmar dónde paga la fianza. */
export const PublicDepositMethodSchema = z.object({ method: DepositPaymentMethodEnum });
export type PublicDepositMethodInput = z.infer<typeof PublicDepositMethodSchema>;

export const CreateContractSchema = z.object({
  customerId: z.string().uuid(),
  unitId: z.string().uuid(),
  startDate: dateOnly,
  endDate: dateOnly.optional(),
  billingCycle: ContractBillingCycleEnum.default('monthly'),
  /**
   * Frecuencia de facturación en meses: 1 (mensual), 6 (semestral), 12 (anual).
   * Con >1 el inquilino prepaga N meses con `prepayDiscountPct` de descuento.
   */
  billingIntervalMonths: z.union([z.literal(1), z.literal(6), z.literal(12)]).default(1),
  /** % de retención de IRPF que practica el inquilino (empresa/profesional). */
  irpfRetentionPct: z.number().min(0).max(50).optional(),
  /** Descuento % sobre el alquiler por prepagar (solo aplica si interval>1). */
  prepayDiscountPct: z.number().min(0).max(90).default(0),
  priceMonthly: positiveDecimal,
  discountAmount: nonNegativeDecimal.default(0),
  discountReason: optionalText(200),
  /**
   * Código promocional opcional. Si se indica y es válido (percentage/fixed),
   * el backend calcula `discountAmount` (recurrente sobre la cuota) y registra
   * el uso; tiene prioridad sobre un `discountAmount` manual.
   */
  promotionCode: z.string().trim().toUpperCase().max(32).optional(),
  /**
   * Cupón: descuento solo sobre el primer pago (no sobre las renovaciones).
   * No se combina con un código promocional.
   */
  couponCode: z.string().trim().toUpperCase().max(40).optional(),
  /**
   * Meses que cubre el primer pago (1, 3, 6 o 12). Después se factura mes a
   * mes. Con prepago semestral/anual el primer pago es ese periodo.
   */
  firstPaymentMonths: FirstPaymentMonthsSchema.default(1),
  depositAmount: nonNegativeDecimal.default(0),
  /**
   * Cómo se cobra la fianza: `online` (junto a la 1ª factura; el acceso llega
   * con las dos pagadas) o `cash` (en el local: la 1ª factura se paga sola y da
   * el acceso; la fianza queda pendiente hasta que el staff la cobre).
   */
  depositPaymentMethod: DepositPaymentMethodEnum.default('online'),
  /** Plan de seguro opcional; la prima se congela y se factura cada mes. */
  insurancePlanId: z.string().uuid().optional(),
  autoRenew: z.boolean().default(true),
  cancellationNoticeDays: z.number().int().min(0).max(365).default(15),
  notes: optionalText(2000),
  /**
   * Condiciones propias de este contrato: van en el texto que firma el
   * inquilino, tras las condiciones generales.
   */
  specificConditions: optionalText(5000),
  /** Reserva que se convierte en este contrato (mismo trastero e inquilino). */
  reservationId: z.string().uuid().optional(),
  /** Entrada de la lista de espera que se convierte en este contrato. */
  waitlistEntryId: z.string().uuid().optional(),
  /** Solicitud de trastero que se atiende con este contrato. */
  unitRequestId: z.string().uuid().optional(),
});
export type CreateContractInput = z.infer<typeof CreateContractSchema>;

/** Solo se permite actualizar campos NO firmados o "meta" tras firmar. */
export const UpdateContractSchema = z
  .object({
    /** Solo en borrador (antes de que lo firme el inquilino). */
    priceMonthly: positiveDecimal.optional(),
    /** Solo en borrador. */
    startDate: dateOnly.optional(),
    /** Solo en borrador. */
    depositAmount: nonNegativeDecimal.optional(),
    /** '' = sin fecha de fin. */
    endDate: dateOnly.optional().or(z.literal('')),
    discountAmount: nonNegativeDecimal.optional(),
    discountReason: optionalText(200),
    autoRenew: z.boolean().optional(),
    cancellationNoticeDays: z.number().int().min(0).max(365).optional(),
    notes: optionalText(2000),
    /** Solo en borrador: lo firmado no se cambia. '' = sin condiciones propias. */
    specificConditions: optionalText(5000),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateContractInput = z.infer<typeof UpdateContractSchema>;

/** Firma del contrato por el staff (opcional: firma asistida en el local). */
export const SignContractSchema = z
  .object({
    signerName: optionalText(160),
    method: z.enum(['drawn', 'typed']).optional(),
    signatureImage: SignatureImageSchema.optional(),
    typedSignature: optionalText(160),
    /**
     * Firma asistida: huella de las condiciones generales que el inquilino
     * acepta en el local (obligatoria si firma él).
     */
    generalTermsHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  // El cuerpo es opcional: firmar sin firma manuscrita envía body vacío.
  .default({});
export type SignContractInput = z.infer<typeof SignContractSchema>;

export const ChangeContractPriceSchema = z.object({
  priceMonthly: positiveDecimal,
  reason: z.string().trim().min(1).max(500),
  /** Desde cuándo vale. Una fecha futura lo deja programado; sin ella, ahora. */
  effectiveDate: dateOnly.optional(),
  /** Avisar al inquilino por correo. */
  notifyCustomer: z.boolean().optional(),
});
export type ChangeContractPriceInput = z.infer<typeof ChangeContractPriceSchema>;

export const AddContractNoteSchema = z.object({
  note: z.string().trim().min(1).max(2000),
});
export type AddContractNoteInput = z.infer<typeof AddContractNoteSchema>;

/** Cambia cómo se cobra la fianza (solo antes de firmar el contrato). */
export const SetDepositPaymentMethodSchema = z.object({ method: DepositPaymentMethodEnum });
export type SetDepositPaymentMethodInput = z.infer<typeof SetDepositPaymentMethodSchema>;

/** Registra el cobro de la fianza en el local (crea el justificante si no existe). */
export const CollectDepositSchema = z.object({
  /** `card`: cobrada con el TPV físico del local. */
  methodType: z.enum(['cash', 'card', 'bank_transfer', 'bizum', 'other']).default('cash'),
});
export type CollectDepositInput = z.infer<typeof CollectDepositSchema>;

/** Liquidación de la fianza al finalizar: importe a devolver + motivo si se retiene. */
/**
 * Activar en bloque contratos migrados de otro sistema (importados como
 * borradores): quedan activos con su fecha de alta original, sin firma ni
 * avisos al inquilino.
 */
export const ActivateImportedContractsSchema = z.object({
  contractIds: z.array(z.string().uuid()).min(1).max(1000),
  /** La fianza ya se cobró en el sistema anterior (queda retenida). */
  depositCollected: z.boolean().default(true),
  /** Primer día que factura la app (lo anterior lo facturó el sistema viejo). */
  billingStartsOn: dateOnly,
});
export type ActivateImportedContractsInput = z.infer<typeof ActivateImportedContractsSchema>;
/** Depósito de la fianza de una vivienda en el organismo autonómico. */
export const UpdateDepositRegistrySchema = z.object({
  body: z.string().trim().min(2).max(200),
  registeredAt: dateOnly,
  reference: z.string().trim().max(100).optional().or(z.literal('')),
  /** Clave del justificante subido (de `deposit-registry/receipt-upload-url`). */
  receiptKey: z.string().max(500).optional(),
  /** Fecha en que se recuperó la fianza del organismo; '' = aún no. */
  recoveredAt: dateOnly.optional().or(z.literal('')),
});
export type UpdateDepositRegistryInput = z.infer<typeof UpdateDepositRegistrySchema>;

export const DepositRegistryReceiptUploadSchema = z.object({
  mimeType: z.enum(['application/pdf', 'image/jpeg', 'image/png']),
});

/** % de retención de IRPF de un contrato (afecta a las facturas que se emitan después). */
export const SetIrpfRetentionSchema = z.object({
  pct: z.number().min(0).max(50),
});
export type SetIrpfRetentionInput = z.infer<typeof SetIrpfRetentionSchema>;

/**
 * Parte de lo retenido que paga un servicio (limpieza, vaciado, retirada de
 * enseres…): se emite una factura con IVA por ese importe (IVA incluido) y se
 * paga con la fianza. Lo que es deuda se aplica a sus facturas; los daños
 * (indemnización) no llevan factura.
 */
export const DepositServiceChargeSchema = z.object({
  description: z.string().trim().min(3).max(200),
  /** Con IVA incluido. */
  amount: z.number().positive().max(100_000),
});
export type DepositServiceChargeInput = z.infer<typeof DepositServiceChargeSchema>;

export const SettleDepositSchema = z.object({
  returnedAmount: z.number().min(0),
  retentionReason: z.string().trim().max(500).optional(),
  serviceCharge: DepositServiceChargeSchema.optional(),
  /** Aplica lo retenido a las facturas pendientes del contrato, de la más antigua a la última. */
  applyToInvoices: z.boolean().optional(),
  /** Cómo y cuándo se devolvió (constancia). */
  returnMethod: z.enum(['bank_transfer', 'cash', 'card', 'bizum', 'other']).optional(),
  returnedOn: dateOnly.optional(),
  returnReference: z.string().trim().max(120).optional(),
  /** Envía al inquilino el justificante por correo. */
  notifyCustomer: z.boolean().optional(),
});
export type SettleDepositInput = z.infer<typeof SettleDepositSchema>;

/** Renovación de contrato: extiende el fin N meses. */
export const RenewContractSchema = z.object({
  months: z.number().int().min(1).max(60),
  /** Cuota del nuevo periodo: se programa para el día siguiente al fin actual. */
  newPrice: positiveDecimal.optional(),
  /**
   * Fin que tenía el contrato cuando se abrió la pantalla: si ya no coincide
   * (otra renovación, un doble clic), no se renueva otra vez.
   */
  expectedEndDate: dateOnly.nullable().optional(),
});
export type RenewContractInput = z.infer<typeof RenewContractSchema>;

/** Traslado de trastero: nueva unidad + cuota opcional + prorrateo del ajuste. */
export const ChangeUnitSchema = z.object({
  newUnitId: z.string().uuid(),
  newPrice: positiveDecimal.optional(),
  /**
   * Si true y la cuota nueva es MAYOR, emite una factura de ajuste con la
   * diferencia prorrateada por los días que restan del mes natural. Si la nueva
   * es menor o igual, no se genera factura (el ahorro se refleja el mes siguiente).
   */
  prorate: z.boolean().optional(),
  /** Una fecha futura deja el traslado programado y reserva el trastero de destino. */
  effectiveDate: dateOnly.optional(),
});
export type ChangeUnitInput = z.infer<typeof ChangeUnitSchema>;

/**
 * Baja pedida desde el panel. `noticeReceivedOn`: día en que avisó el inquilino
 * (por defecto hoy; puede ser pasado, nunca futuro ni anterior a la firma). Sin
 * fecha de fin: el aviso + los días de preaviso (a final de mes si el contrato
 * lo dice).
 */
export const RequestContractEndSchema = z.object({
  endDate: dateOnly.optional(),
  noticeReceivedOn: dateOnly.optional(),
});
export type RequestContractEndInput = z.infer<typeof RequestContractEndSchema>;

/** Enviar el enlace de firma a varios borradores. */
export const BulkContractsSchema = z.object({
  contractIds: z.array(z.string().uuid()).min(1).max(100),
});
export type BulkContractsInput = z.infer<typeof BulkContractsSchema>;

export const CancelContractSchema = z.object({
  reason: optionalText(500),
});
export type CancelContractInput = z.infer<typeof CancelContractSchema>;

// ============================================================================
// Reservations
// ============================================================================

export const ReservationStatusEnum = z.enum([
  'pending',
  'confirmed',
  'expired',
  'converted',
  'cancelled',
]);
export type ReservationStatusValue = z.infer<typeof ReservationStatusEnum>;

export const CreateReservationSchema = z
  .object({
    unitId: z.string().uuid(),
    customerId: z.string().uuid().optional(),
    validFrom: z.string().datetime(),
    validUntil: z.string().datetime(),
    depositAmount: nonNegativeDecimal.default(0),
    notes: optionalText(1000),
    // Reserva manual directa (desde la ficha del trastero): crea la reserva ya
    // `confirmed` y pone el trastero en `reserved` sin pasar por «pendiente».
    confirmImmediately: z.boolean().optional(),
  })
  .refine((v) => new Date(v.validUntil).getTime() > new Date(v.validFrom).getTime(), {
    message: '`validUntil` debe ser posterior a `validFrom`',
    path: ['validUntil'],
  });
export type CreateReservationInput = z.infer<typeof CreateReservationSchema>;

export const CancelReservationSchema = z.object({
  reason: optionalText(500),
  /** Señal cobrada: se la queda el negocio. Sin indicar, lo que diga su ajuste. */
  keepSignal: z.boolean().optional(),
});
export type CancelReservationInput = z.infer<typeof CancelReservationSchema>;

export const ConvertReservationSchema = z.object({
  /** Datos para crear el contrato. Si no se envia `customerId`, se usa el
   *  de la reserva (debe estar presente). */
  customerId: z.string().uuid().optional(),
  startDate: dateOnly,
  endDate: dateOnly.optional(),
  priceMonthly: positiveDecimal,
  discountAmount: nonNegativeDecimal.default(0),
  discountReason: optionalText(200),
  depositAmount: nonNegativeDecimal.default(0),
  billingCycle: ContractBillingCycleEnum.default('monthly'),
});
export type ConvertReservationInput = z.infer<typeof ConvertReservationSchema>;

// ============================================================================
// Interacciones manuales con el inquilino (llamadas, visitas, notas)
// ============================================================================

export const InteractionTypeEnum = z.enum([
  'note',
  'call',
  'visit',
  'meeting',
  'whatsapp',
  'email',
  'other',
]);
export type InteractionTypeValue = z.infer<typeof InteractionTypeEnum>;

export const CreateCustomerInteractionSchema = z.object({
  type: InteractionTypeEnum.default('note'),
  content: z.string().trim().min(1).max(5000),
  /** Cuándo ocurrió la interacción (ISO). Por defecto, ahora. */
  occurredAt: z.string().datetime().optional(),
});
export type CreateCustomerInteractionInput = z.infer<typeof CreateCustomerInteractionSchema>;

/** Enviar un mensaje en el chat con el inquilino (staff o portal). */
export const SendCustomerMessageSchema = z
  .object({
    body: z.string().trim().max(5000).default(''),
    attachment: MessageAttachmentSchema.optional(),
    attachments: z.array(MessageAttachmentSchema).max(MESSAGE_MAX_ATTACHMENTS).optional(),
    /** Nota del equipo: el inquilino no la ve (en el portal se ignora). */
    isInternal: z.boolean().optional(),
  })
  .refine((v) => v.body.length > 0 || v.attachment || (v.attachments?.length ?? 0) > 0, {
    message: 'Escribe un mensaje o adjunta un archivo',
    path: ['body'],
  });
export type SendCustomerMessageInput = z.infer<typeof SendCustomerMessageSchema>;

// --- Seguimientos / recordatorios del staff sobre un inquilino (CRM) ---

export const CreateCustomerFollowupSchema = z.object({
  title: z.string().trim().min(2).max(200),
  note: z.string().trim().max(2000).optional(),
  /** Fecha de vencimiento (YYYY-MM-DD). */
  dueDate: calendarDate,
  /** Responsable (si no, quien lo crea). */
  assignedToUserId: z.string().uuid().optional(),
});
export type CreateCustomerFollowupInput = z.infer<typeof CreateCustomerFollowupSchema>;

export const FollowupStatusEnum = z.enum(['pending', 'done']);
export type FollowupStatusValue = z.infer<typeof FollowupStatusEnum>;

/** Igual que el de los contactos: hecho (con resultado), reabrir, posponer, editar, responsable. */
export const UpdateCustomerFollowupSchema = z
  .object({
    status: FollowupStatusEnum.optional(),
    outcome: z.string().trim().max(2000).optional(),
    dueDate: calendarDate.optional(),
    title: z.string().trim().min(2).max(200).optional(),
    note: z.string().trim().max(2000).nullable().optional(),
    assignedToUserId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateCustomerFollowupInput = z.infer<typeof UpdateCustomerFollowupSchema>;

/** Cuerpo del webhook de email entrante (correo del inquilino ya parseado). */
export const EmailInboundSchema = z.object({
  from: z.string().trim().email().max(320),
  /** Vacío si el correo solo lleva adjuntos. */
  text: z.string().trim().max(20000).default(''),
  subject: z.string().trim().max(500).optional(),
  /** Destinatarios: la dirección de respuesta dice a qué conversación va. */
  to: z.union([z.string().max(2000), z.array(z.string().max(500)).max(20)]).optional(),
  /** Imágenes y PDF en base64. Lo demás se ignora. */
  attachments: z
    .array(
      z.object({
        filename: z.string().trim().min(1).max(200),
        contentType: z.string().trim().max(100),
        contentBase64: z.string().max(15_000_000),
      }),
    )
    .max(MESSAGE_MAX_ATTACHMENTS)
    .optional(),
  /**
   * Veredictos de autenticación del proveedor de email entrante. Sin DMARC
   * `pass` (en `dmarc` o en la cabecera `Authentication-Results` cruda) el
   * mensaje se guarda como «remitente no verificado».
   */
  dmarc: z.string().trim().max(50).optional(),
  dkim: z.string().trim().max(50).optional(),
  spf: z.string().trim().max(50).optional(),
  authenticationResults: z.string().max(5000).optional(),
});
export type EmailInboundInput = z.infer<typeof EmailInboundSchema>;

/**
 * ¿Autentica el proveedor el remitente de un email entrante? Solo DMARC `pass`
 * garantiza que el dominio del `From` es quien envió (DKIM/SPF sueltos pueden
 * pasar para un dominio distinto del `From`).
 */
export function isInboundEmailSenderVerified(
  input: Pick<EmailInboundInput, 'dmarc' | 'authenticationResults'>,
): boolean {
  if (input.dmarc?.trim().toLowerCase() === 'pass') return true;
  return /\bdmarc\s*=\s*pass\b/i.test(input.authenticationResults ?? '');
}
