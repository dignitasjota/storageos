import type { CustomerBillToDto } from './bill-to';
import type { ContractPreOpeningDto } from '../contracts/pre-opening';
import type { MessageAttachmentDto } from '../messages';
import type {
  ContractBillingCycleValue,
  ContractDepositStatusValue,
  ContractEventTypeValue,
  ContractStatusValue,
  CustomerDocumentTypeValue,
  CustomerTypeValue,
  InteractionTypeValue,
  ReservationStatusValue,
} from './schemas';

/** Otro inquilino con el mismo email, teléfono o documento. */
export interface CustomerDuplicateDto {
  id: string;
  displayName: string;
  matches: ('email' | 'phone' | 'document')[];
}

export interface CustomerDto {
  id: string;
  /** Inquilino de prueba de la puesta en marcha: no cuenta en las cifras. */
  isTest: boolean;
  /** Se dio de baja de las comunicaciones comerciales (null = las recibe). */
  marketingOptOutAt: string | null;
  customerType: CustomerTypeValue;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  displayName: string;
  documentType: string | null;
  documentNumber: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  postalCode: string | null;
  country: string;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  notes: string | null;
  tags: string[];
  kycVerified: boolean;
  kycVerifiedAt: string | null;
  /** Sin fianza: sus contratos nuevos salen con fianza 0. */
  depositExempt: boolean;
  /** true si el inquilino tiene el acceso por contraseña al portal activado. */
  portalAccessEnabled: boolean;
  /** Empresas: a dónde van las facturas si no es el email de contacto. */
  billingEmail: string | null;
  /** Facturar a otros datos (p. ej. su empresa); null = los de contacto. */
  billTo: CustomerBillToDto | null;
  /** Días para pagar sus facturas; null = los del negocio. */
  invoiceDueDays: number | null;
  activeContracts: number;
  pendingReservations: number;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerDocumentDto {
  id: string;
  customerId: string;
  type: CustomerDocumentTypeValue;
  fileUrl: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface CustomerDocumentUploadDto {
  uploadUrl: string;
  publicUrl: string;
  expiresIn: number;
  requiredHeaders: Record<string, string>;
  /** Campos del formulario firmado; null = subida con PUT. */
  formFields: Record<string, string> | null;
  key: string;
}

/** URL firmada PUT para subir una foto de inspección directamente a MinIO. */
export interface InspectionPhotoUploadDto {
  uploadUrl: string;
  expiresIn: number;
  requiredHeaders: Record<string, string>;
  /** Campos del formulario firmado; null = subida con PUT. */
  formFields: Record<string, string> | null;
  key: string;
}

/** Foto de inspección con su URL firmada GET (bucket privado) para mostrarla. */
export interface InspectionPhotoDto {
  id: string;
  contractId: string;
  kind: 'checkin' | 'checkout';
  /** URL firmada GET de corta duración (evidencia en bucket privado). */
  url: string;
  note: string | null;
  createdByName: string | null;
  createdAt: string;
}

/** URL firmada GET de corta duración para descargar un documento de un bucket privado. */
export interface SignedDownloadDto {
  url: string;
}

/** Cupón usado en el primer pago de un contrato. */
export interface ContractCouponDto {
  code: string;
  months: number;
  discountAmount: number;
  freeMonths: number;
}

export interface ContractDto {
  id: string;
  contractNumber: string;
  customerId: string;
  customerName: string;
  unitId: string;
  unitCode: string;
  facilityId: string;
  facilityName: string;
  status: ContractStatusValue;
  startDate: string;
  endDate: string | null;
  signedAt: string | null;
  endingRequestedAt: string | null;
  /** Día en que el inquilino avisó de la baja (`YYYY-MM-DD`). */
  noticeReceivedOn: string | null;
  endedAt: string | null;
  cancelledAt: string | null;
  billingCycle: ContractBillingCycleValue;
  /** Frecuencia de facturación en meses: 1 (mensual), 6 (semestral), 12 (anual). */
  billingIntervalMonths: number;
  /** Contrato migrado: primer día que factura la app (null = desde el alta). */
  billingStartsOn: string | null;
  /** % de retención de IRPF que practica el inquilino (0 = sin retención). */
  irpfRetentionPct: number;
  /** Propietario (plan Administrador); null = el propio tenant. */
  ownerId: string | null;
  ownerName: string | null;
  /** Descuento % por prepagar (solo aplica si billingIntervalMonths>1). */
  prepayDiscountPct: number;
  /** Meses que cubre el primer pago (1 = mensual de siempre). */
  firstPaymentMonths: number;
  /** Cupón aplicado al primer pago, si lo hay. */
  coupon: ContractCouponDto | null;
  priceMonthly: number;
  discountAmount: number;
  discountReason: string | null;
  /** Fecha en que expira el descuento recurrente (retención); null = sin fin. */
  discountExpiresAt: string | null;
  effectivePrice: number;
  /** Meses gratis pendientes de consumir (promoción `free_months`). */
  freeMonthsRemaining: number;
  depositAmount: number;
  depositStatus: ContractDepositStatusValue;
  depositReturnedAmount: number;
  depositSettledAt: string | null;
  depositRetentionReason: string | null;
  /** Tipo de inmueble de la unidad: `housing` = vivienda. */
  propertyKind: 'storage' | 'housing';
  /** Vivienda: fianza depositada en el organismo de la comunidad autónoma. */
  depositRegistry: {
    body: string | null;
    registeredAt: string | null;
    reference: string | null;
    hasReceipt: boolean;
    recoveredAt: string | null;
  };
  /** `online` (con la 1ª factura) | `cash` (en el local). */
  depositPaymentMethod: 'online' | 'cash';
  /** Justificante de la fianza y si está cobrado (null = aún no existe). */
  depositReceipt: { id: string; number: string; status: string } | null;
  /** La fianza se cobró de verdad (`depositStatus` solo dice que el contrato la lleva). */
  depositCollected: boolean;
  depositAppliedAmount: number;
  /**
   * Factura con IVA del servicio (limpieza, vaciado…) pagado con la fianza
   * retenida al liquidarla. El número y el total solo vienen en la ficha.
   */
  depositServiceInvoice: { id: string; number: string | null; total: number | null } | null;
  /** Saldo a favor para su próxima factura (una devolución que se quedó). */
  creditBalance: number;
  depositReturnMethod: string | null;
  depositReturnedOn: string | null;
  depositReturnReference: string | null;
  /** Cambio de cuota programado. */
  scheduledPrice: { amount: number; date: string; reason: string | null } | null;
  /**
   * Subida de una tanda de Subidas de precio aún sin aplicar (solo en la
   * ficha; en las listas va a null).
   */
  pendingRentIncrease: {
    rentIncreaseId: string;
    name: string;
    newPrice: number;
    date: string;
  } | null;
  /** No entra en las subidas de precio hasta esta fecha (YYYY-MM-DD). */
  rentIncreaseExemptUntil: string | null;
  rentIncreaseExemptReason: string | null;
  /** % propio de la actualización anual (null = el del negocio). */
  anniversaryUpdatePct: number | null;
  /** Traslado programado. */
  scheduledMove: {
    unitId: string;
    unitCode: string | null;
    date: string;
    price: number | null;
  } | null;
  /** Lo pendiente de cobro del contrato (solo en la lista por páginas). */
  pendingAmount?: number;
  /**
   * El PDF firmado NO viaja aquí como URL permanente (bucket privado, sin
   * firmar): pedir `GET /contracts/:id/signed-pdf` cuando `true` da una URL
   * firmada de corta duración (misma mecánica que el resto de documentos
   * privados del proyecto).
   */
  hasSignedPdf: boolean;
  insurancePlanId: string | null;
  insurancePlanName: string | null;
  insurancePrice: number | null;
  autoRenew: boolean;
  cancellationNoticeDays: number;
  /** La baja surte efecto a final de mes (la regla con la que se firmó). */
  moveOutEndOfMonth: boolean;
  /** Último día para desistir (contrato firmado a distancia por un particular). */
  withdrawalDeadline: string | null;
  /** Cuándo pidió empezar antes de que acabara el plazo de desistimiento. */
  immediateStartRequestedAt: string | null;
  /** Cuándo desistió (el contrato queda cancelado). */
  withdrawnAt: string | null;
  notes: string | null;
  /** Condiciones propias de este contrato (van en lo que se firma). */
  specificConditions: string | null;
  createdAt: string;
  updatedAt: string;
  /** Reserva anticipada en un local por abrir (null si no lo es). */
  preOpening: ContractPreOpeningDto | null;
}

/** Cobros de un contrato para su ficha. */
export interface ContractAccountDto {
  pendingAmount: number;
  overdueAmount: number;
  paidAmount: number;
  nextInvoice: { date: string; amount: number } | null;
}

/** Lo que hay que resolver para que un inquilino se vaya. */
export interface ContractMoveOutDto {
  checkoutPhotos: number;
  pendingInvoices: { id: string; number: string; pending: number; dueDate: string | null }[];
  pendingTotal: number;
  prepaidCredit: { months: number; amount: number } | null;
  hasLiveAccess: boolean;
  otherLiveContracts: number;
}

export interface BulkSignatureResultDto {
  sent: number;
  failed: { contractId: string; contractNumber: string | null; reason: string }[];
}

export interface ContractEventDto {
  id: string;
  eventType: ContractEventTypeValue;
  payload: Record<string, unknown>;
  createdByUserId: string | null;
  createdByName: string | null;
  occurredAt: string;
}

export interface ReservationDto {
  id: string;
  unitId: string;
  unitCode: string;
  facilityId: string;
  facilityName: string;
  customerId: string | null;
  customerName: string | null;
  status: ReservationStatusValue;
  validFrom: string;
  validUntil: string;
  depositPaid: boolean;
  depositAmount: number;
  /** Factura de la señal (null si aún no se ha emitido). */
  depositInvoiceId: string | null;
  /** Precio del trastero (sin IVA): la cuota que se propone al convertirla. */
  unitPriceMonthly: number;
  notes: string | null;
  convertedContractId: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  assignedToUserId: string | null;
  createdAt: string;
}

export interface CustomerInteractionDto {
  id: string;
  type: InteractionTypeValue;
  content: string;
  /** Cuándo ocurrió la interacción (ISO). */
  occurredAt: string;
  /** Usuario (staff) que la registró; null si la creó el sistema. */
  userId: string | null;
  userName: string | null;
  createdAt: string;
}

/** Resumen de mensajes del inquilino sin leer por el staff (para los badges). */
export interface CustomerUnreadSummaryDto {
  /** Total de mensajes sin leer en el tenant. */
  total: number;
  /** Nº de mensajes sin leer por cada cliente con pendientes. */
  byCustomer: Record<string, number>;
}

/**
 * Por dónde sale además la respuesta del equipo: por el canal por el que
 * escribió el inquilino la última vez. WhatsApp solo dentro de las 24 h que
 * permite Meta sin plantilla; pasado ese plazo, por el portal y el correo.
 */
export type ChatReplyChannel = 'whatsapp' | 'email' | null;
export const WHATSAPP_SESSION_HOURS = 24;

export function chatReplyChannel(
  messages: { senderType: 'customer' | 'staff'; channel: string; createdAt: string | Date }[],
  now: Date = new Date(),
): ChatReplyChannel {
  let last: (typeof messages)[number] | undefined;
  for (const m of messages) {
    if (m.senderType !== 'customer') continue;
    if (!last || new Date(m.createdAt) > new Date(last.createdAt)) last = m;
  }
  if (!last) return null;
  if (last.channel === 'email') return 'email';
  if (last.channel === 'whatsapp') {
    const age = now.getTime() - new Date(last.createdAt).getTime();
    return age <= WHATSAPP_SESSION_HOURS * 3600 * 1000 ? 'whatsapp' : null;
  }
  return null;
}

/** Una conversación de la bandeja «Mensajes»: inquilino, último mensaje y no leídos (de quien mira). */
export interface CustomerConversationDto {
  customerId: string;
  customerName: string;
  lastMessage: {
    body: string;
    senderType: 'customer' | 'staff';
    channel: 'portal' | 'whatsapp' | 'email';
    createdAt: string;
  };
  /** Mensajes del inquilino que este usuario aún no ha leído. */
  unread: number;
}

/** Un mensaje del chat bidireccional inquilino <-> staff. */
export interface CustomerMessageDto {
  id: string;
  senderType: 'customer' | 'staff';
  /** Canal de origen del mensaje del inquilino: portal, whatsapp o email. */
  channel: 'portal' | 'whatsapp' | 'email';
  /**
   * `false` solo en emails entrantes sin DMARC `pass`: el remitente (`From`)
   * no está autenticado y podría estar suplantado → el panel lo avisa.
   */
  senderVerified: boolean;
  /** Nombre del staff que escribió (null si lo escribió el inquilino). */
  senderName: string | null;
  body: string;
  /** Imagen o PDF adjunto (URL firmada), o null. */
  attachment: MessageAttachmentDto | null;
  /** Todos los adjuntos del mensaje. */
  attachments: MessageAttachmentDto[];
  /** Nota del equipo: el inquilino no la ve. */
  isInternal: boolean;
  /** Respuesta automática fuera de horario. */
  isAuto: boolean;
  readAt: string | null;
  createdAt: string;
}

/** Un seguimiento/recordatorio del staff sobre un inquilino. */
export interface CustomerFollowupDto {
  id: string;
  customerId: string;
  /** Nombre del inquilino (para la bandeja global). */
  customerName: string;
  title: string;
  note: string | null;
  /** Fecha de vencimiento (ISO date). */
  dueDate: string;
  /** `cancelled`: el inquilino se borró. */
  status: 'pending' | 'done' | 'cancelled';
  completedAt: string | null;
  authorName: string | null;
  assignedToUserId: string | null;
  assignedToName: string | null;
  outcome: string | null;
  createdAt: string;
}

/** Resultado de activar contratos migrados en bloque. */
export interface ActivateImportedContractsResultDto {
  activated: number;
  failed: { contractId: string; contractNumber: string | null; error: string }[];
}
