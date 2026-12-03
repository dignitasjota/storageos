/**
 * Reglas comunes de las facturas de suscripción (TrasterOS → tenant): qué cuenta
 * en el neto facturado, cómo se llama cada estado y cuál es el concepto legal de
 * un cobro. Las usan la página «Facturas emitidas», sus CSV, la exportación para
 * la asesoría, Finanzas, el IVA por trimestre y el informe mensual: todos dan la
 * misma cifra.
 */

/** Importes de una factura (o rectificativa) de suscripción. */
export interface PlatformInvoiceAmountsInput {
  baseAmount: number;
  taxAmount: number;
  total: number;
  /** 'substitution' | 'differences' | null (factura normal). */
  correctionMethod: string | null;
  /** Importes de la factura que rectifica (solo hacen falta en una sustitutiva). */
  rectifies?: { baseAmount: number; taxAmount: number; total: number } | null;
}

/** Lo que una factura suma al neto facturado. */
export interface PlatformInvoiceNet {
  base: number;
  tax: number;
  total: number;
  /** false en una sustitutiva con los mismos importes (no suma nada). */
  counts: boolean;
}

const cents = (n: number): number => Math.round(n * 100);

/**
 * Neto de una factura de suscripción. Regla única:
 * - una factura normal cuenta entera en su fecha, aunque después se sustituya o
 *   se abone (ya se declaró en su periodo);
 * - una rectificativa por diferencias (abono) cuenta en negativo en la suya;
 * - una rectificativa por sustitución cuenta solo la diferencia con la factura
 *   que sustituye (con los mismos importes, cero).
 */
export function platformInvoiceNet(inv: PlatformInvoiceAmountsInput): PlatformInvoiceNet {
  if (inv.correctionMethod === 'substitution') {
    const r = inv.rectifies ?? { baseAmount: 0, taxAmount: 0, total: 0 };
    const base = (cents(inv.baseAmount) - cents(r.baseAmount)) / 100;
    const tax = (cents(inv.taxAmount) - cents(r.taxAmount)) / 100;
    const total = (cents(inv.total) - cents(r.total)) / 100;
    return { base, tax, total, counts: base !== 0 || tax !== 0 || total !== 0 };
  }
  return { base: inv.baseAmount, tax: inv.taxAmount, total: inv.total, counts: true };
}

/** Totales de un conjunto de facturas, separando facturas, abonos y neto. */
export interface PlatformInvoiceTotals {
  /** Facturas (normales y la diferencia de las sustituciones). */
  invoiced: { count: number; base: number; tax: number; total: number };
  /** Abonos (rectificativas por diferencias, en negativo). */
  credited: { count: number; base: number; tax: number; total: number };
  /** Neto = facturas + abonos. */
  net: { base: number; tax: number; total: number };
}

export function platformInvoiceTotals(
  invoices: readonly PlatformInvoiceAmountsInput[],
): PlatformInvoiceTotals {
  const acc = {
    invoiced: { count: 0, base: 0, tax: 0, total: 0 },
    credited: { count: 0, base: 0, tax: 0, total: 0 },
  };
  for (const inv of invoices) {
    const net = platformInvoiceNet(inv);
    const bucket = inv.correctionMethod === 'differences' ? acc.credited : acc.invoiced;
    if (inv.correctionMethod !== 'substitution') bucket.count += 1;
    bucket.base += cents(net.base);
    bucket.tax += cents(net.tax);
    bucket.total += cents(net.total);
  }
  const eur = (c: number) => c / 100;
  return {
    invoiced: {
      count: acc.invoiced.count,
      base: eur(acc.invoiced.base),
      tax: eur(acc.invoiced.tax),
      total: eur(acc.invoiced.total),
    },
    credited: {
      count: acc.credited.count,
      base: eur(acc.credited.base),
      tax: eur(acc.credited.tax),
      total: eur(acc.credited.total),
    },
    net: {
      base: eur(acc.invoiced.base + acc.credited.base),
      tax: eur(acc.invoiced.tax + acc.credited.tax),
      total: eur(acc.invoiced.total + acc.credited.total),
    },
  };
}

/** Estado de una factura de suscripción, en palabras. */
export const PLATFORM_INVOICE_STATUS_LABELS: Record<string, string> = {
  issued: 'Emitida',
  rectified: 'Sustituida',
  cancelled: 'Abonada',
};

export function platformInvoiceStatusLabel(status: string): string {
  return PLATFORM_INVOICE_STATUS_LABELS[status] ?? status;
}

/** Tipo de factura de suscripción, en palabras. */
export function platformInvoiceTypeLabel(inv: {
  invoiceType: string;
  correctionMethod: string | null;
}): string {
  if (inv.invoiceType === 'F1') return 'Factura';
  return inv.correctionMethod === 'substitution'
    ? `Rectificativa ${inv.invoiceType} (sustitución)`
    : `Rectificativa ${inv.invoiceType} (abono)`;
}

/**
 * Descripción que el sistema pone al pago de un extra cobrado aparte
 * («Extra: Cámaras»). Los pagos anteriores al 2026-12 decían «Add-on: X»: se
 * siguen reconociendo.
 */
export const ADDON_PAYMENT_PREFIX = 'Extra:';
/** Prefijos que marcan el cobro de un extra (el actual y el antiguo). */
export const ADDON_PAYMENT_PREFIXES = ['Extra:', 'Add-on:'] as const;
const ADDON_PAYMENT_RE = /^(?:Extra|Add-on):\s*(.+)$/;

/** Descripción del pago de un extra cobrado aparte. */
export function addonPaymentDescription(addonName: string): string {
  return `${ADDON_PAYMENT_PREFIX} ${addonName.trim()}`;
}

/** Nombre del extra de la descripción de su pago (null si no es de un extra). */
export function addonNameFromPaymentDescription(description: string | null): string | null {
  const m = ADDON_PAYMENT_RE.exec(description?.trim() ?? '');
  return m ? m[1]!.trim() : null;
}

/**
 * Concepto legal de la factura de un cobro de la suscripción. La descripción
 * del pago es una nota interna (referencia del banco, «lo trajo Paco»…) y no va
 * a la factura; solo se reconoce el cobro de un extra («Extra: X»), que la
 * pone el sistema.
 */
export function platformSubscriptionConcept(payment: {
  description: string | null;
  planName: string | null;
}): string {
  const addon = addonNameFromPaymentDescription(payment.description);
  if (addon) return `Extra de TrasterOS: ${addon}`;
  return payment.planName
    ? `Suscripción a TrasterOS, plan ${payment.planName}`
    : 'Suscripción a TrasterOS';
}

/** True si el cobro es de un extra (lo marca el sistema al cobrarlo). */
export function isAddonPaymentDescription(description: string | null): boolean {
  return addonNameFromPaymentDescription(description) != null;
}

/** Cobro de la suscripción sin factura (para revisar en «Facturas emitidas»). */
export interface PlatformUninvoicedPaymentDto {
  paymentId: string;
  tenantId: string;
  tenantName: string;
  amount: number;
  provider: string;
  paidAt: string | null;
  /** Devuelto después de cobrarse: al emitir, la factura sale con su abono. */
  refundedAmount: number;
  /** Motivo del último intento fallido (null = aún no se ha intentado). */
  error: string | null;
  failedAt: string | null;
  /** Datos fiscales que le faltan al tenant («Pedir datos»); vacío = completos. */
  fiscalMissing?: string[];
}

/** Abono pendiente: dinero devuelto cuya factura aún no tiene su rectificativa. */
export interface PlatformPendingCreditDto {
  invoiceId: string;
  fullNumber: string;
  tenantId: string;
  tenantName: string;
  amount: number;
  reason: string | null;
  error: string | null;
  failedAt: string | null;
}

/** Lo que hay que revisar en «Facturas emitidas». */
export interface PlatformInvoicesReviewDto {
  uninvoiced: PlatformUninvoicedPaymentDto[];
  pendingCredits: PlatformPendingCreditDto[];
  /** Facturas sin PDF (se generan solas; también con «Generar los PDF que faltan»). */
  withoutPdf: number;
}

/** Resultado de generar los PDF que faltan. */
export interface PlatformInvoicesPdfRepairDto {
  generated: number;
  failed: number;
  remaining: number;
}

/** Resultado de reenviar una factura por correo. */
export interface PlatformInvoiceResendDto {
  sentTo: string;
}
