import type { InvoiceCollectionDto } from './invoice-tools';
import type { InvoiceTaxCategory } from './tax-category';
import type { InvoicingModeValue } from '../accounting';
import type { PortalLocaleValue } from '../portal';
import type {
  AeatStatusValue,
  CorrectionMethodValue,
  DataSubjectRequestTypeValue,
  DunningActionTypeValue,
  InvoiceStatusValue,
  InvoiceTypeValue,
  PaymentGatewayProviderValue,
  PaymentMethodTypeValue,
  PaymentRecordMethodValue,
  PaymentStatusValue,
  PriceModifierTypeValue,
  PricingRuleScopeValue,
  PricingRuleTypeValue,
  PromotionDiscountTypeValue,
  VerifactuModeValue,
} from './schemas';
import type { GeneralTermsToAcceptDto } from '../move-in/types';
import type { TenantPurchase } from '../web/tenant-ecommerce';

export interface InvoiceSeriesDto {
  id: string;
  code: string;
  name: string;
  prefix: string;
  yearScope: boolean;
  nextNumber: number;
  facilityId: string | null;
  isActive: boolean;
  isDefault: boolean;
  /** Serie de rectificativas (la crea la app; las rectificativas van siempre aquí). */
  isRectification: boolean;
  /** Serie de un propietario (plan Administrador); null = del tenant. */
  ownerId: string | null;
  createdAt: string;
}

export interface InvoiceItemDto {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  taxCategory: InvoiceTaxCategory;
  taxAmount: number;
  total: number;
  relatedContractId: string | null;
  relatedUnitId: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  position: number;
}

export interface InvoiceDto {
  id: string;
  invoiceNumber: string;
  seriesId: string;
  seriesCode: string;
  sequenceNumber: number;
  /**
   * Nullable a partir de Fase 13A.3: en facturas simplificadas (F2) el
   * destinatario puede no estar identificado.
   */
  customerId: string | null;
  customerName: string | null;
  /** Adonde se envía la factura: el email de facturación del inquilino o, si no tiene, el suyo. */
  customerEmail: string | null;
  contractId: string | null;
  contractNumber: string | null;
  /** Trastero y local del contrato facturado (null en F2 o facturas sin contrato). */
  unitId: string | null;
  unitCode: string | null;
  facilityId: string | null;
  facilityName: string | null;
  /** Cómo dijo el inquilino que pagaría la factura de su reserva (null = no lo dijo). */
  offlinePaymentMethod: 'bank_transfer' | 'cash' | 'sepa_debit' | null;
  status: InvoiceStatusValue;
  invoiceType: InvoiceTypeValue;
  /**
   * `deposit_receipt`: justificante de fianza (no es factura: sin IVA ni
   * Veri*Factu). `legacy_balance`: saldo pendiente de una factura del sistema
   * anterior (se cobra, pero no es una factura nuestra).
   */
  kind: InvoiceKind;
  /** Saldo anterior: la factura original del otro sistema (null en el resto). */
  legacy: InvoiceLegacyInfoDto | null;
  /** Sin recordatorios ni cobros automáticos (lo importado, hasta activarlos). */
  dunningPaused: boolean;
  /** Justificante: factura con la que se cobra en un solo pago. */
  bundledWithInvoiceId: string | null;
  /** Factura: la fianza que se paga con ella (primer pago de un contrato). */
  bundledDeposit: {
    id: string;
    invoiceNumber: string;
    total: number;
    amountPending: number;
    status: InvoiceStatusValue;
  } | null;
  /**
   * Borrador que se emite al cobrarse (primera factura de una reserva online):
   * sin número hasta que se paga; si la reserva caduca, se anula sin más.
   */
  issueOnPayment: boolean;
  rectifiesInvoiceId: string | null;
  rectifiesInvoiceNumber: string | null;
  /** Fecha de emisión de la factura que rectifica. */
  rectifiesInvoiceDate: string | null;
  /** Rectificativas emitidas sobre esta factura (p. ej. la de abono al anularla). */
  rectifiedBy: {
    id: string;
    invoiceNumber: string | null;
    status: InvoiceStatusValue;
    total: number;
  }[];
  rectificationReason: string | null;
  /** Si esta factura es un recargo por mora, la factura vencida que lo originó. */
  lateFeeForInvoiceId: string | null;
  /** Si esta factura (vencida) ya tiene un recargo emitido, la factura de recargo. */
  lateFeeInvoiceId: string | null;
  correctionMethod: CorrectionMethodValue | null;
  issueDate: string | null;
  dueDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  subtotal: number;
  taxAmount: number;
  total: number;
  amountPaid: number;
  amountRefunded: number;
  /** % de retención de IRPF (0 = sin retención). */
  /** Emisor (plan Administrador): el propietario; null = el propio tenant. */
  ownerId: string | null;
  ownerName: string | null;
  withholdingPct: number;
  /** Retención de IRPF: se resta del total a pagar (el total no cambia). */
  withholdingAmount: number;
  /** Total a pagar = total − retención. */
  amountDue: number;
  /** Lo que falta por pagar; 0 si la factura no se está cobrando (borrador, anulada…). */
  amountPending: number;
  /** Parte saldada con un abono (no es dinero cobrado). */
  amountCompensated: number;
  /** Cobrado de más (se devuelve sin tocar la factura). */
  amountOverpaid: number;
  /** Estado real del cobro (solo en la lista y la ficha). */
  collection?: InvoiceCollectionDto;
  currency: string;
  /**
   * El PDF NO viaja aquí como URL permanente (bucket privado, sin firmar):
   * pedir `GET /invoices/:id/signed-pdf` cuando `true` da una URL firmada de
   * corta duración.
   */
  hasPdf: boolean;
  /** Las que salen en la factura. */
  notes: string | null;
  /** Solo para el negocio. */
  internalNotes: string | null;
  /** Motivo de una simplificada de más de 400 €. */
  simplifiedJustification: string | null;
  hash: string | null;
  previousHash: string | null;
  qrCodeUrl: string | null;
  verifactuMode: VerifactuModeValue;
  aeatSentAt: string | null;
  aeatStatus: AeatStatusValue | null;
  aeatCsv: string | null;
  /** Lo que dijo la AEAT del último registro (motivo del rechazo o de los avisos). */
  aeatMessage: string | null;
  holdedDocumentId: string | null;
  /** Sistema que emitió la factura: la app (Veri*Factu) o Holded. */
  issuedBy: InvoicingModeValue;
  paidAt: string | null;
  cancelledAt: string | null;
  /** Anulada por haberse emitido por error (queda `cancelled`, fuera de los libros). */
  voidedAt: string | null;
  voidReason: string | null;
  items: InvoiceItemDto[];
  createdAt: string;
  updatedAt: string;
}

export interface PaymentDto {
  id: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  customerId: string | null;
  customerName: string;
  paymentMethodId: string | null;
  amount: number;
  currency: string;
  status: PaymentStatusValue;
  methodType: PaymentRecordMethodValue;
  gateway: PaymentGatewayProviderValue;
  gatewayPaymentId: string | null;
  paidAt: string | null;
  refundedAt: string | null;
  refundedAmount: number;
  failureReason: string | null;
  createdAt: string;
}

export interface PaymentMethodDto {
  id: string;
  customerId: string;
  type: PaymentMethodTypeValue;
  gateway: PaymentGatewayProviderValue;
  last4: string | null;
  brand: string | null;
  expMonth: number | null;
  expYear: number | null;
  isDefault: boolean;
  mandateReference: string | null;
  createdAt: string;
}

export interface SetupIntentResponseDto {
  clientSecret: string;
  setupIntentId: string;
  customerId: string;
  /** Publishable key de la plataforma. */
  publishableKey: string;
  /** Stripe Connect: cuenta del tenant (el formulario de Stripe se abre con ella). */
  stripeAccount: string | null;
}

export interface DunningActionDto {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  actionType: DunningActionTypeValue;
  status: 'scheduled' | 'executed' | 'failed' | 'cancelled';
  scheduledFor: string;
  executedAt: string | null;
  notes: string | null;
}

export interface PricingRuleDto {
  id: string;
  name: string;
  scope: PricingRuleScopeValue;
  targetId: string | null;
  ruleType: PricingRuleTypeValue;
  conditions: Record<string, unknown>;
  modifierType: PriceModifierTypeValue;
  modifierValue: number;
  validFrom: string | null;
  validUntil: string | null;
  priority: number;
  isActive: boolean;
}

export interface PromotionDto {
  id: string;
  code: string;
  name: string;
  discountType: PromotionDiscountTypeValue;
  discountValue: number;
  appliesTo: Record<string, unknown>;
  maxUses: number | null;
  usedCount: number;
  validFrom: string | null;
  validUntil: string | null;
  isActive: boolean;
  /** Se anuncia en la web pública y su código vale en la reserva online. */
  announceOnWeb: boolean;
  /** Meses que dura el descuento; null = todo el contrato. */
  durationMonths: number | null;
  unitTypeIds: string[];
  facilityIds: string[];
  newCustomersOnly: boolean;
  oncePerCustomer: boolean;
  createdAt: string;
}

/** Lo que ha dado de sí una promoción. */
export interface PromotionResultsDto {
  contracts: {
    id: string;
    contractNumber: string;
    customerId: string;
    customerName: string;
    unitCode: string;
    status: string;
    startDate: string;
    /** Descuento en cada cuota, sin IVA (0 si eran meses gratis o ya terminó). */
    monthlyDiscount: number;
    /** Cuotas gratis que le quedan. */
    freeMonthsRemaining: number;
  }[];
  /** Contratos que la usan y siguen en vigor. */
  liveContracts: number;
  /** Lo que descuenta cada mes en los contratos en vigor, sin IVA. */
  monthlyCost: number;
  /** Lo que pagan cada mes esos contratos, sin IVA. */
  monthlyRevenue: number;
}

/** Promoción aplicada en la reserva online (la que el negocio anuncia en su web). */
export interface WebPromotionDto {
  code: string;
  name: string;
  /** Cuota mensual sin la promoción, sin IVA. */
  listPrice: number;
  /** Descuento en cada cuota, sin IVA (0 si son meses gratis). */
  monthlyDiscount: number;
  /** Meses completos gratis (los días sueltos de la entrada se cobran). */
  freeMonths: number;
  /** El primer pago va entero: los gratis son los primeros completos de después. */
  freeAfterFirstPayment?: boolean;
  /** Meses que dura el descuento; null = todo el contrato. */
  durationMonths?: number | null;
}

/** Resultado de validar/previsualizar un código promocional. */
export interface ValidatePromotionResultDto {
  valid: boolean;
  /** Motivo si `valid` es false (not_found | inactive | expired | not_started | max_uses_reached | not_for_unit | not_with_prepay | unit_type | facility | new_customers_only | already_used). */
  reason: string | null;
  code: string;
  discountType: PromotionDiscountTypeValue | null;
  /** Descuento mensual resultante (€) sobre el precio dado. */
  discountAmount: number;
  /** Precio mensual tras el descuento. */
  effectivePrice: number;
  /** Meses gratis (solo promociones `free_months`); null en otros tipos. */
  freeMonths: number | null;
  /** Meses que dura el descuento (sin valor, todo el contrato). */
  durationMonths?: number | null;
}

export interface DataSubjectRequestDto {
  id: string;
  customerId: string | null;
  /** Nombre del inquilino enlazado (solo en el listado). */
  customerName: string | null;
  email: string;
  requestType: DataSubjectRequestTypeValue;
  status: 'open' | 'in_progress' | 'fulfilled' | 'denied';
  submittedAt: string;
  dueAt: string;
  fulfilledAt: string | null;
  exportFileUrl: string | null;
  notes: string | null;
  /** Día en que llegó la solicitud (null = el día en que se dio de alta). */
  receivedAt: string | null;
  /** Motivo de la denegación (se le comunicó al interesado). */
  rejectionReason: string | null;
}

/** Una cosa que se borra o se conserva al anonimizar a un inquilino. */
export interface AnonymizePreviewItemDto {
  /** Qué es, en palabras (p. ej. «Documentos subidos»). */
  label: string;
  /** Cuántos hay (null = no se cuenta, p. ej. los datos de la ficha). */
  count: number | null;
  /** Aclaración (p. ej. por qué se conserva). */
  note?: string;
}

/** GET /rgpd/customers/:id/anonymize-preview — qué pasará al anonimizarlo. */
export interface AnonymizePreviewDto {
  customerName: string;
  /** Lo que se borra o se vacía. Solo lo que tiene algo. */
  deleted: AnonymizePreviewItemDto[];
  /** Lo que se conserva (obligación legal o prueba). */
  kept: AnonymizePreviewItemDto[];
  blockers: {
    /** Contratos en vigor o con la baja pedida: impiden anonimizar. */
    liveContracts: number;
    /** Reservas en curso: impiden anonimizar. */
    reservations: number;
    /** Lo que debe (emitido sin cobrar): pide confirmación. */
    debt: number;
    /** Borradores de contrato que se cancelarán antes. */
    draftContracts: number;
    /** Adeudos en una remesa SEPA sin cerrar: impiden anonimizar. */
    pendingDebits: number;
    /** Adeudos cobrados por el banco sin aplicar ni resolver: impiden anonimizar. */
    unappliedDebits: number;
  };
  /** Sin contratos vivos, reservas en curso ni adeudos por resolver. */
  canAnonymize: boolean;
}

export interface BillingMetricsDto {
  /** Monthly Recurring Revenue (suma de cuotas efectivas de contratos active+ending). */
  mrr: number;
  /** Importe pendiente de cobro (issued + overdue). */
  outstanding: number;
  /** Facturas vencidas (count). */
  overdueCount: number;
  /** Facturas pagadas este mes. */
  paidThisMonth: number;
  /** Importe cobrado este mes. */
  collectedThisMonth: number;
  /** Top 5 clientes por facturado en los ultimos 12 meses. */
  topCustomers: Array<{
    customerId: string;
    customerName: string;
    total: number;
  }>;
}

/** Por qué se rechazó un cobro, en una clave que el cliente traduce. */
export type PaymentFailureCode =
  | 'insufficient_funds'
  | 'expired_card'
  | 'authentication'
  | 'declined'
  | 'returned';

/** Respuesta del portal del cliente (lectura de sus facturas). */
export interface PortalInvoiceDto {
  id: string;
  invoiceNumber: string;
  issueDate: string | null;
  dueDate: string | null;
  total: number;
  amountPaid: number;
  amountPending: number;
  status: InvoiceStatusValue;
  /** `GET /portal/me/invoices/:id/signed-pdf` da una URL firmada de corta duración (si no hay PDF, se genera). */
  hasPdf: boolean;
  /** Hay un cobro en curso (SEPA/GoCardless `processing`) sobre esta factura. */
  paymentInProgress: boolean;
  /** Saldo del programa anterior en pausa: no va en la remesa, se paga aquí. */
  collectionPaused: boolean;
  /**
   * Primer pago de un contrato sin las condiciones generales aceptadas: hay que
   * marcar la casilla antes de pagar (null si no hace falta).
   */
  generalTerms: (GeneralTermsToAcceptDto & { contractId: string }) | null;
  /**
   * `deposit_receipt`: justificante de fianza (se paga junto a su factura).
   * `legacy_balance`: saldo pendiente del sistema anterior.
   */
  kind: InvoiceKind;
  /** Saldo anterior: número de la factura original (null en el resto). */
  legacyNumber: string | null;
  /**
   * Factura: lo pendiente de su justificante de fianza, que se cobra en el
   * mismo pago (0 si no tiene). Justificante: id de la factura con la que se
   * paga mientras esa siga pendiente (entonces no tiene botón propio).
   */
  bundledReceiptPending: number;
  paidWithInvoiceId: string | null;
  /** Trastero y periodo que cubre (facturas del alquiler). */
  unitCode: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  /** Es un recargo por retraso de otra factura (su número). */
  lateFeeForNumber: string | null;
  /** Líneas de la factura (concepto e importe con IVA). */
  lines: { description: string; total: number }[];
  /**
   * Último cobro rechazado mientras siga pendiente. `code` se traduce en el
   * cliente; `reason` es el texto en claro (español) para lo que no lo tiene.
   */
  lastFailure: { at: string; reason: string | null; code: PaymentFailureCode | null } | null;
  /** Contrato al que pertenece (null en ventas y otras sueltas). */
  contractId: string | null;
  /** Lo que el inquilino dijo que haría con este pago pendiente. */
  offlineChoice: {
    method: 'bank_transfer' | 'cash' | 'sepa_debit';
    /** Solo con transferencia: a dónde y con qué concepto. */
    transfer: { iban: string; holder: string; concept: string } | null;
  } | null;
  /** Es un abono (rectificativa en negativo) de esta factura. */
  creditForNumber: string | null;
  /** Retención de IRPF que se descuenta de lo que paga (0 si no tiene). */
  withholdingAmount: number;
  /**
   * La factura está en un plan de pago: la cuota que toca pagar ahora (en la
   * factura más antigua del plan con algo pendiente; en las demás, null).
   */
  planInstallment: { amount: number; dueDate: string; late: boolean } | null;
}

/**
 * Factura, justificante de fianza (no es factura: fuera de IVA y Veri*Factu) o
 * saldo anterior (deuda de una factura del sistema anterior: se cobra aquí,
 * pero no es factura nuestra: fuera de libros, Veri*Factu, Holded y facturado).
 */
export type InvoiceKind = 'invoice' | 'deposit_receipt' | 'legacy_balance';

/** La factura del sistema anterior de la que sale un saldo pendiente. */
export interface InvoiceLegacyInfoDto {
  /** Número en el sistema anterior (null si se importó un total por inquilino). */
  number: string | null;
  /** Fecha de la factura original (YYYY-MM-DD). */
  issueDate: string | null;
  /** Programa de origen («SpaceManager»…). */
  source: string | null;
  /** Lote de importación (para deshacerlo). */
  importId: string | null;
}

export interface PortalSessionDto {
  customerId: string;
  customerName: string;
  email: string;
  tenantName: string;
  tenantSlug: string;
  /** White-label: color de marca (hex) y logo del operador (null si no configurado). */
  brandColor: string | null;
  logoUrl: string | null;
  /** JWT corto para autenticar requests del portal. */
  accessToken: string;
  expiresIn: number;
  /** Idioma preferido del inquilino (persistido en su perfil). */
  locale: PortalLocaleValue;
  /** El negocio está suspendido o de baja: solo puede abrir la puerta y ver su código. */
  limited?: boolean;
}

/** Resultado del cobro lanzado desde el portal (`POST /portal/me/invoices/:id/charge`). */
export interface PortalChargeResultDto {
  paymentId: string;
  status: PaymentStatusValue;
  failureReason: string | null;
  /**
   * El banco pide confirmar el pago (3-D Secure): se completa en el navegador
   * con estos datos y después se llama a `POST /portal/me/payments/:id/sync`.
   */
  authentication: {
    clientSecret: string;
    publishableKey: string;
    stripeAccount: string | null;
  } | null;
  /**
   * Primer pago de una contratación ya cobrado que tiene que contar el
   * navegador en Google Analytics (el servidor no lo manda). Sin datos personales.
   */
  purchase?: BrowserPurchaseDto | null;
}

/** Compra para GA4 y el negocio de cuyo permiso de cookies depende. */
export interface BrowserPurchaseDto {
  tenantSlug: string;
  purchase: TenantPurchase;
}

export interface RedsysSettingsDto {
  merchantCode: string;
  terminal: string;
  environment: 'test' | 'live';
  enabled: boolean;
  /** El comercio acepta Bizum (el banco debe tenerlo activo en el TPV). */
  bizumEnabled: boolean;
  /** true si hay clave secreta guardada (nunca se devuelve). */
  hasSecretKey: boolean;
  /** Pago por referencia activado (tarjeta guardada + cobro automático). */
  cardOnFileEnabled: boolean;
  /**
   * TPV de la plataforma: tenants que se cobran solos con su tarjeta guardada
   * (para avisar antes de apagar el TPV o el pago por referencia).
   */
  autoChargeTenants?: number;
  /** Cuáles (los 30 primeros por nombre), para avisar antes de guardar. */
  autoChargeTenantList?: { id: string; name: string }[];
}

/**
 * Resultado de «Probar TPV» de Redsys. `ok` = el comercio, el terminal y la
 * clave son correctos; `unknown` = Redsys respondió algo que no permite
 * asegurarlo (`message` lo explica).
 */
export interface RedsysTestResultDto {
  ok: boolean;
  status: 'ok' | 'bad_key' | 'bad_merchant' | 'unreachable' | 'unknown';
  /** Código que devolvió Redsys (p. ej. `SIS0042`), si lo hay. */
  code: string | null;
  message: string;
}

/**
 * Formas de pago guardadas de los inquilinos, por pasarela: lo que deja de
 * funcionar si se apaga. `autoChargedContracts` = contratos vivos cuyo
 * inquilino la tiene como forma de pago por defecto (sus cuotas se cobran
 * solas con ella).
 */
export interface SavedPaymentMethodsGroupDto {
  customers: number;
  methods: number;
  autoChargedContracts: number;
}

export interface SavedPaymentMethodsSummaryDto {
  /** Tarjetas guardadas en Stripe, por cuenta (null = la de la plataforma). */
  stripe: SavedPaymentMethodsGroupDto & {
    byAccount: { stripeAccountId: string | null; customers: number; methods: number }[];
    /** Tarjetas en la cuenta de Stripe conectada ahora mismo. */
    currentAccount: SavedPaymentMethodsGroupDto | null;
  };
  /** Tarjetas guardadas en Redsys (pago por referencia). */
  redsys: SavedPaymentMethodsGroupDto;
  /** Mandatos de domiciliación de GoCardless. */
  gocardless: SavedPaymentMethodsGroupDto;
  /** Mandatos SEPA activos y firmados para las remesas del banco. */
  sepa: SavedPaymentMethodsGroupDto;
  /** El negocio cobra solo al emitir cada factura. */
  autoChargeOnIssue: boolean;
}

/** Config de GoCardless por tenant (nunca devuelve el token ni el secret). */
export interface GoCardlessSettingsDto {
  environment: 'sandbox' | 'live';
  enabled: boolean;
  /** true si hay access token guardado. */
  hasAccessToken: boolean;
  /** true si hay webhook secret guardado. */
  hasWebhookSecret: boolean;
  /** Dirección completa que hay que dar de alta como webhook en GoCardless. */
  webhookUrl: string;
}

/** Resultado de probar la conexión con GoCardless. */
export interface GoCardlessTestResultDto {
  ok: boolean;
  /** Nombre del acreedor (creditor) si la conexión funciona. */
  creditorName: string | null;
  error: string | null;
}

/** Inicio del mandato GoCardless: URL a la que mandar al cliente a autorizar. */
export interface GoCardlessMandateStartDto {
  authorisationUrl: string;
  billingRequestId: string;
}

/** Parámetros del formulario que el navegador auto-envía a Redsys. */
export interface RedsysRedirectDto {
  url: string;
  signatureVersion: string;
  merchantParameters: string;
  signature: string;
  /**
   * Pago de la suscripción sin nada que cobrar (cupón del 100 %): ya se ha
   * registrado y no hay que ir al TPV (los demás campos van vacíos).
   */
  paidWithoutCharge?: boolean;
  /** Primer pago de una contratación: lo que contará Google Analytics a la vuelta. */
  purchase?: BrowserPurchaseDto | null;
}

/** Resultado de una acción en lote sobre facturas: cuáles fueron OK y cuáles no. */
export interface BulkInvoiceActionResultDto {
  succeeded: string[];
  /** Cobros que han empezado y se confirman más tarde (adeudo SEPA). */
  processing?: string[];
  failed: {
    id: string;
    error: string;
    /** Por qué no se ha podido, para enseñarlo tal cual. */
    message?: string;
    invoiceNumber?: string | null;
  }[];
}

/** `GET /invoices/:id/late-fee-preview`. */
export interface LateFeePreviewDto {
  amount: number;
  type: 'percentage' | 'fixed';
  value: number;
}

/** Oferta activa de un trastero concreto. */
export interface UnitOfferDto {
  promotionId: string;
  unitId: string;
  code: string;
  freeMonths: number;
  validUntil: string;
}

/**
 * Recibo devuelto: un cobro ya cobrado que se ha devuelto (banco, contracargo
 * de tarjeta, fallo tardío de la domiciliación) o un adeudo que el banco
 * rechazó al confirmar la remesa SEPA.
 */
export type ReturnedReceiptKind =
  | 'bank_return'
  | 'chargeback'
  | 'direct_debit_return'
  | 'sepa_rejected';

export interface ReturnedReceiptDto {
  /** Id del cobro devuelto o del adeudo rechazado. */
  id: string;
  kind: ReturnedReceiptKind;
  /** ISO. Fecha de la devolución (o de la confirmación de la remesa). */
  date: string;
  amount: number;
  reason: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** Estado actual de la factura (si ya se volvió a cobrar, `paid`). */
  invoiceStatus: string | null;
  /** Lo que sigue pendiente de esa factura. */
  invoicePending: number;
  customerId: string | null;
  customerName: string | null;
  facilityName: string | null;
  /** Remesa SEPA del adeudo, si viene de una. */
  remittanceName: string | null;
  /** Código de devolución SEPA (AM04, MD06…), si se sabe. */
  returnCode: string | null;
  /** Devoluciones de este inquilino en los últimos 12 meses (esta incluida). */
  customerReturns12m: number;
  /** El inquilino tiene una tarjeta o domiciliación guardada para volver a cobrar. */
  chargeable: boolean;
  /** La factura de gastos por esta devolución, si ya se aplicaron. */
  returnFeeInvoiceId: string | null;
}

export interface ReturnedReceiptsDto {
  from: string;
  to: string;
  /** Gastos por recibo devuelto de la plantilla del contrato; null = ninguno. */
  returnFee: number | null;
  items: ReturnedReceiptDto[];
  totals: {
    count: number;
    amount: number;
    /** Importe que sigue sin cobrar de las facturas afectadas. */
    stillPending: number;
    /** Inquilinos con 2 o más devoluciones en los últimos 12 meses. */
    repeatCustomers: number;
    byKind: { kind: ReturnedReceiptKind; count: number; amount: number }[];
  };
}
