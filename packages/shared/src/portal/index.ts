import { z } from 'zod';

import { AccessWindowSchema } from '../access/schemas';
import { AddOpsFileSchema, IncidentCategoryEnum } from '../operations/daily-ops';
import { SepaBicSchema, SepaIbanSchema } from '../sepa';

import type { ContractPreOpeningDto } from '../contracts/pre-opening';
import type { ContractDepositStatusValue, ContractStatusValue } from '../customers/schemas';
import type { OpeningException, OpeningHours } from '../facilities/schemas';
import type { OpsFileDto } from '../operations/daily-ops';

/** Idiomas soportados por el portal del inquilino. */
export const PortalLocaleEnum = z.enum(['es', 'en']);
export type PortalLocaleValue = z.infer<typeof PortalLocaleEnum>;

/**
 * Contrato del inquilino que espera su firma (se le envió el enlace o reservó
 * online y no firmó): el área de clientes lo enseña con «Firmar».
 */
export interface PortalPendingSignatureDto {
  id: string;
  contractNumber: string;
  unitCode: string;
  facilityName: string;
  startDate: string;
  /** Cuota mensual con IVA (alquiler menos descuento). */
  priceMonthlyWithVat: number;
  /** Hasta cuándo se le guarda el trastero (reserva online), o null. */
  holdUntil: string | null;
  /** La reservó él y aún no la ha pagado: puede anularla. */
  cancellable: boolean;
  /** Ya firmada: solo le falta pagar. */
  signed: boolean;
}

/** Enlace de firma nuevo para un contrato pendiente (el anterior deja de valer). */
export interface PortalSignLinkDto {
  token: string;
}

/** Contrato tal como lo ve el inquilino en su portal. */
export interface PortalContractDto {
  id: string;
  contractNumber: string;
  unitCode: string;
  facilityId: string;
  facilityName: string;
  status: ContractStatusValue;
  startDate: string;
  endDate: string | null;
  priceMonthly: number;
  effectivePrice: number;
  /** Cuota con IVA (lo que paga cada mes por el trastero). */
  effectivePriceWithVat: number;
  /** Trastero o vivienda. */
  propertyKind: 'storage' | 'housing';
  unitAreaM2: number | null;
  cancellationNoticeDays: number;
  /** La baja surte efecto el último día del mes en que se cumple el preaviso. */
  moveOutEndOfMonth: boolean;
  /** Último día para desistir, mientras pueda hacerlo (null si no aplica o ya pasó). */
  withdrawalDeadline: string | null;
  endingRequestedAt: string | null;
  /** Fianza/depósito y su estado. */
  depositAmount: number;
  depositStatus: ContractDepositStatusValue;
  /** Descuento recurrente (€) y meses gratis pendientes (promoción). */
  discountAmount: number;
  freeMonthsRemaining: number;
  /** Seguro/protección de contenido contratado (null si no tiene). */
  insurancePlanId: string | null;
  insurancePlanName: string | null;
  insurancePrice: number | null;
  /** Prima del seguro con IVA. */
  insurancePriceWithVat: number | null;
  /** true si hay PDF del contrato firmado disponible para descargar. */
  hasSignedPdf: boolean;
  /** La fianza se ha cobrado de verdad (`depositStatus: held` solo dice que la lleva). */
  depositCollected: boolean;
  /** El seguro está dado de baja y cubre hasta este día (YYYY-MM-DD), incluido. */
  insuranceEndsOn: string | null;
  /** Si quita ahora el seguro, seguirá cubierto hasta este día. */
  insuranceRemovalDate: string | null;
  /** true si la baja en curso la pidió el inquilino y aún puede anularla o moverla. */
  moveOutEditable: boolean;
  /** true si el trastero tiene el candado puesto por impago (expediente overlock). */
  overlocked: boolean;
  /** Reserva anticipada en un local por abrir (null si no lo es). */
  preOpening: ContractPreOpeningDto | null;
  /**
   * Cambio de cuota ya anunciado (null si no hay). Si es una subida, puede
   * darse de baja antes de esa fecha sin preaviso (condición 4 del contrato).
   */
  upcomingPrice: {
    monthlyWithVat: number;
    date: string;
    canLeaveWithoutNotice: boolean;
  } | null;
}

/** Contrato ya terminado o cancelado, en solo lectura. */
export interface PortalPastContractDto {
  id: string;
  contractNumber: string;
  unitCode: string;
  facilityName: string;
  status: ContractStatusValue;
  startDate: string;
  endDate: string | null;
  depositAmount: number;
  depositStatus: ContractDepositStatusValue;
  depositCollected: boolean;
  /** Lo que se devolvió de la fianza (null si no se ha liquidado). */
  depositReturnedAmount: number | null;
  /** Por qué se retuvo una parte, y cuándo se liquidó. */
  depositRetentionReason: string | null;
  depositSettledOn: string | null;
  hasSignedPdf: boolean;
}

/** Un pago del inquilino, visto en su portal (historial de cobros). */
export interface PortalPaymentDto {
  id: string;
  amount: number;
  currency: string;
  status: string;
  methodType: string;
  /** Lo devuelto de este cobro (0 si nada). */
  refundedAmount: number;
  /** Cuándo se cobró (ISO); null si aún no liquidado. */
  paidAt: string | null;
  /** Nº de factura asociada (si la hay). */
  invoiceNumber: string | null;
  createdAt: string;
}

/** Datos del local donde el inquilino tiene un trastero. */
export interface PortalFacilityDto {
  id: string;
  name: string;
  address: string | null;
  city: string | null;
  postalCode: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  /** Toque de queda de acceso (HH:MM), si está activo. */
  accessCurfewEnabled: boolean;
  accessCurfewStart: string | null;
  accessCurfewEnd: string | null;
  /** Fotos del local (públicas). */
  imageUrls?: string[];
  /** Horario de apertura del local (atención), por día. */
  openingHours?: OpeningHours;
  /** Festivos y días con otro horario que vienen. */
  openingExceptions?: OpeningException[];
  /** Cómo llegar (indicaciones del negocio). */
  directions?: string | null;
  houseRules?: string | null;
  timezone?: string;
  /** Sus trasteros en este local y en qué planta están. */
  myUnits?: { code: string; floorName: string | null }[];
  /** Mapa para incrustar y enlace «Cómo llegar». */
  mapEmbedUrl?: string | null;
  directionsUrl?: string | null;
  /** WhatsApp del negocio (número para wa.me) si lo tiene activo. */
  whatsappNumber?: string | null;
  /** Sus trasteros en este local. */
  myUnitCodes?: string[];
  /** Planos de las plantas donde tiene trastero, con el suyo marcado. */
  plans?: PortalFacilityPlanDto[];
}

export interface PortalFacilityPlanDto {
  floorName: string;
  /** Imagen del plano (enlace temporal) o null si no tiene. */
  imageUrl: string | null;
  width: number;
  height: number;
  units: { code: string; x: number; y: number; width: number; height: number; mine: boolean }[];
}

/** URL temporal para descargar un documento (p. ej. el contrato firmado). */
export interface PortalDownloadDto {
  url: string;
}

/** Magic link de acceso al portal generado por el staff para un inquilino. */
export interface PortalMagicLinkDto {
  url: string;
  /** Caducidad del enlace (ISO). */
  expiresAt: string;
}

/** Datos de perfil del inquilino que él mismo puede ver/editar en el portal. */
export interface PortalProfileDto {
  customerType: 'individual' | 'business';
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  /** Solo lectura: el email es el identificador de acceso (lo cambia el staff). */
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  postalCode: string | null;
  country: string;
  documentType: string | null;
  billingEmail: string | null;
  documentNumber: string | null;
  /** true si el inquilino ya tiene una contraseña de portal configurada. */
  hasPortalPassword: boolean;
  /** Idioma preferido del inquilino en el portal. */
  locale: PortalLocaleValue;
}

const optionalProfileText = (max: number) => z.string().trim().max(max).optional();

/**
 * Edición del propio perfil desde el portal. Campos opcionales: un campo
 * presente con cadena vacía se interpreta como "borrar". El email NO se puede
 * cambiar aquí (identificador de login).
 */
/** Países que se pueden elegir (ISO 3166-1 alfa-2). */
export const COUNTRY_CODES: readonly string[] = (
  'AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS ' +
  'MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
  'UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW'
).split(' ');

/** Al menos 6 cifras y solo los signos de un teléfono. */
export function isValidProfilePhone(value: string): boolean {
  return /^\+?[\d\s()./-]+$/.test(value) && value.replace(/\D/g, '').length >= 6;
}

export const PortalUpdateProfileSchema = z.object({
  firstName: optionalProfileText(120),
  lastName: optionalProfileText(120),
  companyName: optionalProfileText(200),
  phone: optionalProfileText(40).refine(
    (v) => !v || isValidProfilePhone(v),
    'El teléfono no es válido: usa solo números, con el prefijo si es de fuera',
  ),
  address: optionalProfileText(200),
  city: optionalProfileText(120),
  postalCode: optionalProfileText(20),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .refine((v) => COUNTRY_CODES.includes(v), 'Elige el país de la lista')
    .optional(),
  documentType: optionalProfileText(30),
  documentNumber: optionalProfileText(60),
  /** Empresas: a dónde van las facturas si no es el email de acceso. */
  billingEmail: z
    .string()
    .trim()
    .toLowerCase()
    .email('Email no válido')
    .optional()
    .or(z.literal('')),
  locale: PortalLocaleEnum.optional(),
});
export type PortalUpdateProfileInput = z.infer<typeof PortalUpdateProfileSchema>;

/** Compra de accesorios desde el portal: líneas {producto, cantidad}. */
export const PortalPurchaseSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().positive().max(99),
      }),
    )
    .min(1),
});
export type PortalPurchaseInput = z.infer<typeof PortalPurchaseSchema>;

/** El inquilino contrata (planId) o quita (null) el seguro en uno de sus contratos. */
export const PortalSetInsuranceSchema = z.object({
  planId: z.string().uuid().nullable(),
});
export type PortalSetInsuranceInput = z.infer<typeof PortalSetInsuranceSchema>;

/** Solicitud de baja (move-out) desde el portal. */
export const RequestMoveOutSchema = z.object({
  /** Fecha de salida deseada (YYYY-MM-DD); debe respetar el preaviso. */
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD'),
});
export type RequestMoveOutInput = z.infer<typeof RequestMoveOutSchema>;

/** Incidencia reportada por el inquilino desde el portal. */
export const PortalReportIncidentSchema = z.object({
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(2000).optional(),
  /** Contrato (trastero) al que se refiere; con uno solo se toma ese. */
  contractId: z.string().uuid().optional(),
  category: IncidentCategoryEnum.optional(),
  /** Fotos subidas antes con `/portal/me/incidents/photo-upload-url`. */
  photos: z.array(AddOpsFileSchema).max(4).optional(),
});
export type PortalReportIncidentInput = z.infer<typeof PortalReportIncidentSchema>;

/** Un mensaje de la conversación de una incidencia. */
export interface PortalIncidentCommentDto {
  id: string;
  body: string;
  fromCustomer: boolean;
  createdAt: string;
  photos: OpsFileDto[];
}

/** Lo que el inquilino escribe en una incidencia suya. */
export const PortalIncidentReplySchema = z.object({
  body: z.string().trim().min(1).max(2000),
  photos: z.array(AddOpsFileSchema).max(4).optional(),
});
export type PortalIncidentReplyInput = z.infer<typeof PortalIncidentReplySchema>;

/** Días que hay para reabrir una incidencia cerrada. */
export const PORTAL_INCIDENT_REOPEN_DAYS = 15;

/** Problema general de un local, avisado a sus inquilinos. */
export interface PortalFacilityNoticeDto {
  id: string;
  facilityName: string;
  text: string;
  createdAt: string;
  expectedDate: string | null;
}

/** «No puedo entrar». */
export const PortalAccessHelpSchema = z.object({
  problem: z.enum(['code', 'door', 'phone', 'other']),
  deviceId: z.string().uuid().optional(),
  note: z.string().trim().max(500).optional(),
});
export type PortalAccessHelpInput = z.infer<typeof PortalAccessHelpSchema>;

/** Horario en el que el negocio contesta los mensajes. */
export interface PortalMessageHoursDto {
  /** Horario semanal; null si no hay ninguno configurado. */
  hours: OpeningHours | null;
  openNow: boolean;
}

export interface PortalIncidentDto {
  /** Cuándo se espera resolverla (YYYY-MM-DD). */
  expectedDate: string | null;
  comments: PortalIncidentCommentDto[];
  /** Cerrada hace poco: se puede reabrir. */
  canReopen: boolean;
  id: string;
  title: string;
  description: string | null;
  status: string;
  severity: string;
  createdAt: string;
  /** Qué se hizo, al resolverla o descartarla. */
  resolution: string | null;
  closedAt: string | null;
  category: string;
  unitCode: string | null;
  photos: { id: string; filename: string; mimeType: string; url: string }[];
}

/** Acceso adicional que el inquilino se crea desde el portal (familiar, etc.). */
const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha no válida');
const timeString = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora no válida');

export const PortalCreateExtraAccessSchema = z.object({
  label: z.string().trim().min(1).max(60),
  /** Último día que vale (sin él, no caduca). */
  expiresOn: dayString.optional(),
  /** Franja en la que puede entrar (sin ella, a cualquier hora). */
  window: AccessWindowSchema.optional(),
});
export type PortalCreateExtraAccessInput = z.infer<typeof PortalCreateExtraAccessSchema>;

/** Disponibilidad + precio del pase nocturno (para la card del portal). */
export interface PortalNightPassInfoDto {
  enabled: boolean;
  /** Precio del pase (sin IVA; la factura añade el 21%). */
  price: number;
  /** Locales donde el inquilino tiene contrato vivo: el pase abre solo el elegido. */
  facilities: { id: string; name: string }[];
}

/** Compra del pase nocturno: el local es obligatorio si hay más de uno. */
export const PortalBuyNightPassSchema = z.object({
  facilityId: z.string().uuid().optional(),
});
export type PortalBuyNightPassInput = z.infer<typeof PortalBuyNightPassSchema>;

/** Un pase nocturno comprado por el inquilino (historial). */
export interface PortalNightPassDto {
  id: string;
  /** active = sin usar y vigente · used = ya utilizado · expired = caducó sin usar. */
  status: 'active' | 'used' | 'expired';
  createdAt: string;
  expiresAt: string | null;
  /** Local para el que se compró (null en pases anteriores a 2026-09). */
  facilityName: string | null;
}

/** Una línea de lo que paga cada mes (un contrato), con IVA. */
export interface PortalAccountLineDto {
  contractId: string;
  unitCode: string;
  facilityName: string;
  rent: number;
  insurance: number;
  insuranceName: string | null;
  total: number;
  /** 1 = mensual; 6/12 = prepago semestral/anual. */
  billingIntervalMonths: number;
  ending: boolean;
}

/** Paso del escalado de un impago que aún no ha ocurrido o ya ocurrió. */
export interface PortalDunningStepDto {
  type: 'email_reminder' | 'email_reminder_final' | 'late_fee' | 'access_block' | 'legal_notice';
  date: string;
  done: boolean;
}

/**
 * «Mi cuenta» del inquilino (`GET /portal/me/account`): lo que paga al mes
 * con IVA, cómo se le cobra, el próximo cargo y, si debe algo, cuánto y qué
 * pasará si no paga.
 */
export interface PortalAccountDto {
  monthly: number;
  lines: PortalAccountLineDto[];
  /** card | sepa_debit | sepa_mandate | null (se paga a mano). */
  payVia: 'card' | 'sepa_debit' | 'sepa_mandate' | null;
  /** Marca de la tarjeta (si es tarjeta). */
  payBrand: string | null;
  payLast4: string | null;
  /**
   * Mandato SEPA cobrable (firmado o firmado fuera, activo): sus recibos van en
   * la remesa del negocio. Es una forma de pago aunque no tenga tarjeta ni IBAN
   * guardados en la pasarela.
   */
  sepaMandate: { reference: string; ibanLast4: string } | null;
  /** Se cobra solo (tarjeta o adeudo guardados con cobro automático, o remesa SEPA). */
  automatic: boolean;
  /** El negocio ofrece domiciliar desde el portal (tarjeta o GoCardless). */
  canSetupAutomatic: boolean;
  nextCharge: { date: string; amount: number } | null;
  /** Ya se está cobrando (adeudo en curso o en remesa): no hay que pagarlo. */
  inProgress: number;
  overdue: {
    amount: number;
    since: string;
    days: number;
    steps: PortalDunningStepDto[];
    /** El acceso está cortado por este impago y ya no abre ninguna puerta. */
    accessBlocked: boolean;
    /** El corte está en marcha pero alguna puerta aún no lo ha recibido. */
    accessCutPending: boolean;
  } | null;
  /** Emitido y aún no vencido (sin contar lo que se está cobrando). */
  pendingNotDue: number;
  /**
   * Planes de pago que va cumpliendo: sus facturas no se le reclaman enteras,
   * solo la cuota que toca.
   */
  plan: { invoiceIds: string[]; installments: { amount: number; dueDate: string }[] } | null;
  /** La reserva online del negocio, para quien ya no tiene ningún trastero. */
  bookingUrl?: string | null;
}

/** Un aviso que el negocio le envió por correo (recordatorio, subida de precio…). */
export interface PortalNoticeDto {
  id: string;
  subject: string;
  body: string;
  sentAt: string;
}

// ============================================================================
// Formas de pago sin pasarela (transferencia, en el local, domiciliación SEPA)
// ============================================================================

export const OfflinePaymentMethodEnum = z.enum(['bank_transfer', 'cash', 'sepa_debit']);
export type OfflinePaymentMethodValue = z.infer<typeof OfflinePaymentMethodEnum>;

/** Horas que se amplía la reserva al elegir transferencia o pago en el local. */
export const OFFLINE_PAYMENT_EXTRA_HOURS = 24;

/** POST /portal/me/invoices/:id/offline-payment — cómo va a pagar el inquilino. */
export const PortalOfflinePaymentSchema = z
  .object({
    method: OfflinePaymentMethodEnum,
    /** Solo domiciliación: cuenta del inquilino. */
    iban: SepaIbanSchema.optional(),
    bic: SepaBicSchema,
  })
  .refine((v) => v.method !== 'sepa_debit' || !!v.iban, {
    message: 'Indica el IBAN de la cuenta a domiciliar',
    path: ['iban'],
  });
export type PortalOfflinePaymentInput = z.infer<typeof PortalOfflinePaymentSchema>;

/** Formas de pago que ofrece el negocio al inquilino. */
export interface PortalPaymentOptionsDto {
  /** Tarjeta por Stripe. */
  cardPayments: boolean;
  /** Transferencia (el IBAN le llega por correo). */
  bankTransfer: boolean;
  /** Pagar en el local. */
  payAtFacility: boolean;
  /** Domiciliación con la remesa SEPA del negocio. */
  sepaDebit: boolean;
  /**
   * Cuenta de demostración: pago con tarjeta SIMULADO (no habla con ninguna
   * pasarela ni cobra nada; apunta el cobro dentro de la demo).
   */
  demoCard: boolean;
}

export interface PortalDemoCardPaymentResultDto {
  status: 'succeeded';
}

export interface PortalOfflinePaymentResultDto {
  method: OfflinePaymentMethodValue;
  /** Hasta cuándo se guarda el trastero (null si la factura no es de una reserva). */
  holdUntil: string | null;
  /** Transferencia: a qué correo se han enviado los datos. */
  emailSentTo: string | null;
  /** Domiciliación: enlace para firmar el mandato (null si ya tenía uno firmado). */
  mandateSigningUrl: string | null;
}

// ============================================================================
// Pase de visita (PIN de un día que crea el propio inquilino)
// ============================================================================

export const PortalVisitorPassSchema = z
  .object({
    /** Nombre de quien viene (si no es una persona autorizada guardada). */
    name: z.string().trim().max(120).optional(),
    authorizedPersonId: z.string().uuid().optional(),
    /** Local de la visita (obligatorio si tiene trasteros en varios). */
    facilityId: z.string().uuid().optional(),
    /** Día de la visita (por defecto, hoy). */
    date: dayString.optional(),
    /** Desde qué hora vale. */
    from: timeString.optional(),
    /** Hasta qué hora vale (por defecto, hasta medianoche). */
    to: timeString.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from < v.to, {
    message: 'La hora de inicio debe ser anterior a la de fin',
    path: ['to'],
  })
  .refine((v) => !!v.authorizedPersonId || (v.name?.length ?? 0) >= 2, {
    message: 'Indica quién va a venir',
    path: ['name'],
  });
export type PortalVisitorPassInput = z.infer<typeof PortalVisitorPassSchema>;

/** El contrato tal y como lo firmó (texto congelado al firmar). */
export interface PortalContractTermsDto {
  contractNumber: string;
  signedAt: string | null;
  text: string | null;
  hasSignedPdf: boolean;
}

/** Facturas de un año en un ZIP (resumen CSV + PDF de cada una). */
export interface PortalAnnualInvoicesDto {
  url: string;
  year: number;
  invoices: number;
  withPdf: number;
}

/** Cambio del email de acceso: se confirma con un enlace al email nuevo. */
export const PortalEmailChangeSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  /** Con contraseña puesta. */
  currentPassword: z.string().max(200).optional(),
  /** Sin contraseña: el código enviado al email actual. */
  code: z.string().trim().max(20).optional(),
});
export type PortalEmailChangeInput = z.infer<typeof PortalEmailChangeSchema>;

/** Código al email de la ficha antes de cambiar cómo se entra. */
export const PortalSecurityCodeSchema = z.object({ purpose: z.enum(['password', 'email']) });
export type PortalSecurityCodePurpose = z.infer<typeof PortalSecurityCodeSchema>['purpose'];

/** «Cerrar sesiones del portal» desde la ficha: por defecto quita también la contraseña. */
export const RevokePortalSessionsSchema = z.object({ removePassword: z.boolean().default(true) });

/** La sesión renovada no pasa de estos días desde la última identificación. */
export const PORTAL_MAX_SESSION_DAYS = 90;

export const PortalEmailChangeConfirmSchema = z.object({
  token: z.string().trim().min(10).max(300),
});

/** Preferencias de comunicación del inquilino. */
export interface PortalPreferencesDto {
  /** Aviso en el móvil cuando alguien use un código que ha dado él. */
  accessUseAlerts: boolean;
  /** Recibe ofertas y campañas del negocio. */
  marketing: boolean;
  /** Recibe avisos por WhatsApp (si no, solo por correo). */
  whatsapp: boolean;
}

export const PortalPreferencesSchema = z.object({
  marketing: z.boolean().optional(),
  whatsapp: z.boolean().optional(),
  accessUseAlerts: z.boolean().optional(),
});
export type PortalPreferencesInput = z.infer<typeof PortalPreferencesSchema>;

/** Ficha de un contrato en el área de clientes. */
export interface PortalContractDetailDto {
  contractId: string;
  cancellationNoticeDays: number;
  billingIntervalMonths: number;
  /** Cuotas que ha tenido, con IVA y sin el descuento (la primera, al firmar). */
  priceHistory: { date: string; monthlyWithVat: number }[];
  /** Puede pedir que se le renueve (tiene fecha de fin y no se renueva solo). */
  canRequestRenewal: boolean;
  renewalRequested: boolean;
}

/** Lo que pasará si da de baja el contrato ese día. */
export interface PortalMoveOutPreviewDto {
  /** Último día del contrato (ya llevado a fin de mes si aplica). */
  endDate: string;
  /** Lo que debe hoy de este contrato. */
  pendingAmount: number;
  /** Cuotas que aún se le cobrarán hasta irse (estimación, con IVA). */
  upcomingAmount: number;
  /** Lo que se le abona de lo pagado por adelantado (null si nada). */
  prepaidCredit: { months: number; amount: number } | null;
  depositAmount: number;
  depositCollected: boolean;
  /** Días que tiene el negocio para devolver la fianza. */
  depositReturnDays: number;
}

/** Meses que puede pagar por adelantado de un contrato. */
export interface PortalAdvanceOptionDto {
  contractId: string;
  unitCode: string;
  options: { months: number; periodStart: string; periodEnd: string; total: number }[];
}

export const PortalAdvanceSchema = z.object({
  months: z.union([z.literal(3), z.literal(6), z.literal(12)]),
});
export type PortalAdvanceInput = z.infer<typeof PortalAdvanceSchema>;

export const PortalRenewalRequestSchema = z.object({
  months: z.number().int().min(1).max(60),
});
export type PortalRenewalRequestInput = z.infer<typeof PortalRenewalRequestSchema>;
