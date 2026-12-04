/**
 * Desglose por líneas de una factura de Stripe para la factura de suscripción.
 * Funciones puras (sin Stripe ni BD) para poder probarlas.
 *
 * Con la API de Stripe del SDK instalado (`2026-04-22.dahlia`), cada línea trae:
 * - `amount`: importe ANTES de los descuentos (cupón de la suscripción);
 * - `discount_amounts[]` (y `pretax_credit_amounts[]` de tipo `discount`): lo
 *   que el cupón quita a esa línea;
 * - `pricing.price_details.price`: el Price (ya no hay `line.price`);
 * - `parent.subscription_item_details.proration` /
 *   `parent.invoice_item_details.proration`: si es una proración (ya no hay
 *   `line.proration`).
 */

/** Forma mínima de una línea de factura de Stripe que se usa aquí. */
export interface StripeLineLike {
  amount?: number | null;
  quantity?: number | null;
  description?: string | null;
  discount_amounts?: Array<{ amount: number }> | null;
  pretax_credit_amounts?: Array<{ amount: number; type?: string | null }> | null;
  pricing?: { price_details?: { price?: string | null; product?: string | null } | null } | null;
  parent?: {
    type?: string | null;
    subscription_item_details?: { proration?: boolean | null } | null;
    invoice_item_details?: { proration?: boolean | null } | null;
  } | null;
  /** API antigua (por si llega una factura antigua). */
  price?: string | { id?: string; product?: string | { id?: string } | null } | null;
  proration?: boolean | null;
}

/** Línea ya repartida en base e IVA, en euros. */
export interface SplitLine {
  kind: 'plan' | 'addon' | 'adjustment';
  description: string;
  quantity: number;
  unitAmount: number;
  baseAmount: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  position: number;
}

/** Id del Price de una línea (API nueva o antigua). */
export function stripeLinePriceId(line: StripeLineLike): string | null {
  if (typeof line.price === 'string') return line.price;
  if (line.price && typeof line.price === 'object' && line.price.id) return line.price.id;
  return line.pricing?.price_details?.price ?? null;
}

/** Id del producto de Stripe de una línea (no cambia al cambiar el precio). */
export function stripeLineProductId(line: StripeLineLike): string | null {
  if (line.price && typeof line.price === 'object') {
    const product = line.price.product;
    if (typeof product === 'string') return product;
    if (product && typeof product === 'object' && product.id) return product.id;
  }
  return line.pricing?.price_details?.product ?? null;
}

/** True si la línea es una proración (cambio de plan a mitad de periodo). */
export function stripeLineIsProration(line: StripeLineLike): boolean {
  return Boolean(
    line.proration ||
    line.parent?.subscription_item_details?.proration ||
    line.parent?.invoice_item_details?.proration,
  );
}

/** Importe de la línea DESPUÉS de los descuentos, en céntimos. */
export function stripeLineNetCents(line: StripeLineLike): number {
  const amount = line.amount ?? 0;
  const discounts = (line.discount_amounts ?? []).reduce((s, d) => s + (d.amount ?? 0), 0);
  if (discounts > 0) return amount - discounts;
  // Versiones de la API que solo informan el descuento como crédito antes de impuestos.
  const credits = (line.pretax_credit_amounts ?? [])
    .filter((c) => !c.type || c.type === 'discount')
    .reduce((s, c) => s + (c.amount ?? 0), 0);
  return amount - credits;
}

/** Base e IVA de un importe con IVA incluido (en céntimos): la base redondeada y el IVA = total − base. */
export function splitGrossCents(
  grossCents: number,
  taxRate: number,
): { baseCents: number; taxCents: number } {
  const baseCents = Math.round(grossCents / (1 + taxRate / 100));
  return { baseCents, taxCents: grossCents - baseCents };
}

/**
 * Líneas de la factura de suscripción a partir de las de Stripe, con IVA y
 * descuentos, cuadradas al céntimo con lo cobrado (`invoiceTotalCents`). Devuelve
 * null si no se pueden cuadrar (la factura irá entonces en una sola línea).
 *
 * Con precios con IVA incluido las líneas ya lo llevan; con precios +IVA vienen
 * sin él y se escalan a lo cobrado (`total / total_excluding_tax`).
 */
export function buildStripeInvoiceLines(args: {
  lines: readonly StripeLineLike[];
  invoiceTotalCents: number;
  totalExcludingTaxCents: number | null;
  taxRate: number;
  planByPrice: ReadonlyMap<string, string>;
  addonByPrice: ReadonlyMap<string, string>;
  /**
   * Extras por su producto de Stripe: tras cambiar el precio de un extra, quien
   * conserva el Price anterior sigue con el mismo producto (sin esto su línea
   * salía con el concepto del plan).
   */
  addonByProduct?: ReadonlyMap<string, string>;
  /** Concepto de una línea que no es de un plan ni de un extra conocido. */
  fallbackDescription: string;
}): SplitLine[] | null {
  const { lines, invoiceTotalCents: total } = args;
  if (lines.length === 0 || total <= 0) return null;
  const net = lines.map(stripeLineNetCents);
  const sumNet = net.reduce((s, n) => s + n, 0);
  const tolerance = lines.length;
  let factor: number;
  if (Math.abs(sumNet - total) <= tolerance) {
    factor = 1; // las líneas ya llevan el IVA (o no hay IVA aparte)
  } else if (
    args.totalExcludingTaxCents &&
    args.totalExcludingTaxCents > 0 &&
    Math.abs(sumNet - args.totalExcludingTaxCents) <= tolerance
  ) {
    factor = total / args.totalExcludingTaxCents; // precios +IVA
  } else {
    return null;
  }
  const gross = net.map((n) => Math.round(n * factor));
  const diff = total - gross.reduce((s, g) => s + g, 0);
  if (Math.abs(diff) > tolerance) return null;
  if (diff !== 0) {
    // El céntimo de redondeo va a la línea de mayor importe.
    let idx = 0;
    gross.forEach((g, i) => {
      if (Math.abs(g) > Math.abs(gross[idx]!)) idx = i;
    });
    gross[idx]! += diff;
  }
  return lines.map((line, i): SplitLine => {
    const priceId = stripeLinePriceId(line);
    const planName = priceId ? args.planByPrice.get(priceId) : undefined;
    const productId = stripeLineProductId(line);
    const addonName =
      (priceId ? args.addonByPrice.get(priceId) : undefined) ??
      (productId && !planName ? args.addonByProduct?.get(productId) : undefined);
    const proration = stripeLineIsProration(line);
    const kind = addonName ? 'addon' : proration ? 'adjustment' : 'plan';
    const name = addonName
      ? `Extra de TrasterOS: ${addonName}`
      : planName
        ? `Suscripción a TrasterOS, plan ${planName}`
        : args.fallbackDescription;
    const description = proration ? `Ajuste por cambio de plan · ${name}` : name;
    const grossCents = gross[i]!;
    const { baseCents, taxCents } = splitGrossCents(grossCents, args.taxRate);
    const quantity = line.quantity && line.quantity > 0 ? line.quantity : 1;
    return {
      kind,
      description,
      quantity,
      unitAmount: Math.round(grossCents / quantity) / 100,
      baseAmount: baseCents / 100,
      taxRate: args.taxRate,
      taxAmount: taxCents / 100,
      total: grossCents / 100,
      position: i,
    };
  });
}
