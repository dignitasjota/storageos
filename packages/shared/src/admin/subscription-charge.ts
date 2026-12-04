// ============================================================================
// Cálculo único de la cuota de la suscripción a TrasterOS (plataforma → tenant)
//
// Una sola función para todas las vías: la deuda y la próxima cuota
// (`platform-due.ts`), la remesa SEPA, el cobro con tarjeta (Redsys), el pago a
// mano, el pago por cuotas, el simulador de cuota y las propuestas, Stripe (el
// cupón que se le manda) y el MRR. Antes había cinco cálculos que no daban lo
// mismo; con esta, el mismo céntimo en todas.
//
// Reglas (decisiones del dueño, 2026-12-04):
//  1. El cupón descuenta solo la CUOTA DEL PLAN (con los trasteros de más del
//     plan por trastero), nunca los extras. Uno de porcentaje, ese % de esa
//     cuota; uno fijo, ese importe por mes, con tope en esa cuota.
//     Con precios «+IVA», el descuento se calcula sobre la base (sin IVA) y
//     después se aplica el IVA; con «IVA incluido», sobre el importe con IVA.
//  2. «Primeras N cuotas» son N MESES. En una cuota anual se descuenta la parte
//     proporcional (los meses del cupón que caen en esa anualidad / 12), una vez.
//     Un cupón fijo descuenta su importe por cada mes que cubre.
//  8. Sin precio anual (o plan por trastero) no hay ciclo anual: se cobra mensual.
//
// Todas las cifras van en euros con dos decimales. Las líneas llevan el importe
// que se cobra (con IVA si los precios son «+IVA»; tal cual si lo incluyen).
// ============================================================================

export type ChargeCycle = 'monthly' | 'yearly';

/** Cómo van los precios de la plataforma. */
export interface ChargePricing {
  /** Los precios de planes y extras ya incluyen el IVA. */
  includeVat: boolean;
  /** Tipo de IVA en % (21). */
  taxRate: number;
}

export interface ChargePlanInput {
  name: string;
  /** Precio mensual de lista: el congelado de la suscripción o el del catálogo. */
  priceMonthly: number;
  /** Precio anual de lista (0 o null = el plan no tiene pago anual). */
  priceYearly: number | null;
  /** Trasteros incluidos (plan por trastero, Basic): sin pago anual. */
  includedUnits?: number | null;
}

/** Trasteros de más del plan por trastero: van con la cuota y llevan el cupón. */
export interface ChargeExtraUnitsInput {
  quantity: number;
  /**
   * Precio de un trastero al mes: el CONGELADO EN LA SUSCRIPCIÓN
   * (`tenant_subscriptions.extra_unit_price`, decisión 14), no el de la fila del
   * extra interno; si la suscripción no lo tiene, el de la fila.
   */
  unitPrice: number;
  /** Nombre del extra interno («Trasteros de más»). */
  name?: string;
}

/** Un extra que va en la misma cuota (nunca lleva el cupón). */
export interface ChargeLineAddonInput {
  id?: string;
  name: string;
  /** Precio de una unidad al mes (el congelado o el del tramo). */
  unitPrice: number;
  quantity: number;
}

export interface ChargeCouponInput {
  code: string;
  discountType: 'percentage' | 'fixed';
  /** % (0-100) o € por mes. */
  discountValue: number;
  /**
   * Meses de descuento que le quedan desde el inicio de ESTA cuota (null =
   * para siempre). 0 = ya no descuenta.
   */
  monthsLeft: number | null;
}

export interface SubscriptionChargeInput {
  plan: ChargePlanInput;
  /** Ciclo pedido; si el plan no admite anual se cobra mensual (ver `cycle` del resultado). */
  cycle: ChargeCycle;
  extraUnits?: ChargeExtraUnitsInput | null;
  addons?: ChargeLineAddonInput[];
  coupon?: ChargeCouponInput | null;
  pricing: ChargePricing;
}

export type ChargeLineKind = 'plan' | 'extra_units' | 'addon' | 'coupon';

export interface ChargeLine {
  kind: ChargeLineKind;
  label: string;
  /** Nombre del plan o del extra (sin cantidades ni «anual»). */
  name: string;
  quantity: number;
  /** Lo que se cobra por esta línea (con IVA si los precios son «+IVA»). Negativo en el cupón. */
  amount: number;
  /** La misma línea sin IVA. */
  net: number;
}

export interface SubscriptionCharge {
  /** Ciclo con el que se cobra (mensual si el plan no admite anual). */
  cycle: ChargeCycle;
  /** Meses que cubre la cuota (1 o 12). */
  periodMonths: number;
  /** Líneas de la cuota sin el cupón. */
  lines: ChargeLine[];
  /** La línea del cupón (negativa), si descuenta algo. */
  couponLine: ChargeLine | null;
  /** Suma de las líneas (sin cupón). */
  gross: number;
  /** Parte de la cuota sobre la que se aplica el cupón (plan + trasteros de más). */
  couponBase: number;
  /** Lo que descuenta el cupón en esta cuota (≥ 0, con IVA si «+IVA»). */
  discount: number;
  /** El mismo descuento sin IVA. */
  discountNet: number;
  /** Meses del cupón que consume esta cuota (0 sin cupón o sin meses). */
  couponMonthsUsed: number;
  /** Lo que se cobra: gross − discount. */
  total: number;
  /** Base imponible y cuota de IVA del total. */
  base: number;
  vat: number;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;

/** ¿Admite el plan pago anual? Solo con precio anual y sin cuota por trastero. */
export function planSupportsYearly(
  plan: Pick<ChargePlanInput, 'priceYearly' | 'includedUnits'>,
): boolean {
  return Number(plan.priceYearly ?? 0) > 0 && plan.includedUnits == null;
}

/** Ciclo real: el pedido, salvo anual en un plan que no lo admite (mensual). */
export function chargeCycleFor(
  plan: Pick<ChargePlanInput, 'priceYearly' | 'includedUnits'>,
  wanted: string | null | undefined,
): ChargeCycle {
  return wanted === 'yearly' && planSupportsYearly(plan) ? 'yearly' : 'monthly';
}

/**
 * Meses de descuento de un cupón por tenant: «primeras N cuotas» = N meses;
 * «un solo uso» sin cuotas = un mes; sin ninguna de las dos, para siempre (null).
 */
export function couponDurationMonths(coupon: {
  durationMonths: number | null;
  oncePerTenant: boolean;
}): number | null {
  if (coupon.durationMonths != null) return Math.max(1, Math.floor(coupon.durationMonths));
  return coupon.oncePerTenant ? 1 : null;
}

/** Importe que se cobra por un precio de lista (+IVA o IVA incluido). */
export function chargeAmount(listPrice: number, pricing: ChargePricing): number {
  return pricing.includeVat ? r2(listPrice) : r2(listPrice * (1 + pricing.taxRate / 100));
}

/** Importe sin IVA de un precio de lista. */
function listNet(listPrice: number, pricing: ChargePricing): number {
  return pricing.includeVat ? r2(listPrice / (1 + pricing.taxRate / 100)) : r2(listPrice);
}

function line(
  kind: ChargeLineKind,
  label: string,
  name: string,
  quantity: number,
  list: number,
  pricing: ChargePricing,
): ChargeLine {
  return {
    kind,
    label,
    name,
    quantity,
    amount: chargeAmount(list, pricing),
    net: listNet(list, pricing),
  };
}

/**
 * Lo que se cobra por UNA cuota de la suscripción: plan del ciclo, trasteros de
 * más, extras que van en la cuota y el cupón (reglas 1, 2 y 8 de arriba).
 */
export function computeSubscriptionCharge(input: SubscriptionChargeInput): SubscriptionCharge {
  const { plan, pricing } = input;
  const cycle = chargeCycleFor(plan, input.cycle);
  const months = cycle === 'yearly' ? 12 : 1;
  const yearly = cycle === 'yearly';
  const planList = yearly ? Number(plan.priceYearly ?? 0) : Number(plan.priceMonthly);
  const lines: ChargeLine[] = [
    line(
      'plan',
      `Plan ${plan.name}${yearly ? ' (anual)' : ''}`,
      plan.name,
      1,
      Number.isFinite(planList) && planList > 0 ? planList : 0,
      pricing,
    ),
  ];
  const units = input.extraUnits;
  if (units && units.quantity > 0 && units.unitPrice > 0) {
    const name = units.name ?? 'Trasteros de más';
    lines.push(
      line(
        'extra_units',
        `${name}${units.quantity > 1 ? ` × ${units.quantity}` : ''}${yearly ? ' (12 meses)' : ''}`,
        name,
        units.quantity,
        units.unitPrice * units.quantity * months,
        pricing,
      ),
    );
  }
  for (const a of input.addons ?? []) {
    if (!(a.quantity > 0) || !(a.unitPrice > 0)) continue;
    lines.push(
      line(
        'addon',
        `${a.name}${a.quantity > 1 ? ` × ${a.quantity}` : ''}${yearly ? ' (12 meses)' : ''}`,
        a.name,
        a.quantity,
        a.unitPrice * a.quantity * months,
        pricing,
      ),
    );
  }
  const gross = r2(lines.reduce((s, l) => s + l.amount, 0));
  const baseLines = lines.filter((l) => l.kind === 'plan' || l.kind === 'extra_units');
  const couponBase = r2(baseLines.reduce((s, l) => s + l.amount, 0));
  const couponBaseNet = r2(baseLines.reduce((s, l) => s + l.net, 0));

  // ---- cupón
  let discount = 0;
  let discountNet = 0;
  let couponMonthsUsed = 0;
  const c = input.coupon;
  const value = c ? Number(c.discountValue) : 0;
  if (c && value > 0 && couponBase > 0) {
    const covered =
      c.monthsLeft == null ? months : Math.min(Math.max(0, Math.floor(c.monthsLeft)), months);
    if (covered > 0) {
      couponMonthsUsed = covered;
      const frac = covered / months;
      const rate = pricing.taxRate / 100;
      if (pricing.includeVat) {
        discount =
          c.discountType === 'percentage'
            ? r2((couponBase * Math.min(value, 100) * frac) / 100)
            : Math.min(r2(value * covered), r2(couponBase * frac));
        discountNet = r2(discount / (1 + rate));
      } else {
        discountNet =
          c.discountType === 'percentage'
            ? r2((couponBaseNet * Math.min(value, 100) * frac) / 100)
            : Math.min(r2(value * covered), r2(couponBaseNet * frac));
        discount = Math.min(couponBase, r2(discountNet * (1 + rate)));
      }
    }
  }
  const couponLine: ChargeLine | null =
    c && discount > 0
      ? {
          kind: 'coupon',
          label: `Cupón ${c.code}`,
          name: c.code,
          quantity: 1,
          amount: -discount,
          net: -discountNet,
        }
      : null;
  const total = r2(gross - discount);
  const base = pricing.includeVat
    ? r2(total / (1 + pricing.taxRate / 100))
    : r2(lines.reduce((s, l) => s + l.net, 0) - discountNet);
  return {
    cycle,
    periodMonths: months,
    lines,
    couponLine,
    gross,
    couponBase,
    discount,
    discountNet,
    couponMonthsUsed,
    total,
    base,
    vat: r2(total - base),
  };
}

export interface ChargeSeries {
  /** Cada cuota, en orden (el cupón va gastando sus meses). */
  periods: SubscriptionCharge[];
  gross: number;
  discount: number;
  total: number;
  /** Meses del cupón que consumen todas (para anotarlos). */
  couponMonthsUsed: number;
}

/**
 * `count` cuotas seguidas de la misma suscripción (pago de varios meses, pago
 * por cuotas, remesa con varias cuotas vencidas): el cupón descuenta las que
 * le quedan y después se cobra el precio completo.
 */
export function computeChargeSeries(input: SubscriptionChargeInput, count: number): ChargeSeries {
  const n = Math.max(1, Math.floor(count));
  const periods: SubscriptionCharge[] = [];
  let left = input.coupon ? input.coupon.monthsLeft : null;
  for (let i = 0; i < n; i++) {
    const coupon = input.coupon ? { ...input.coupon, monthsLeft: left } : null;
    const charge = computeSubscriptionCharge({ ...input, coupon });
    periods.push(charge);
    if (left != null) left = Math.max(0, left - charge.couponMonthsUsed);
  }
  return {
    periods,
    gross: r2(periods.reduce((s, p) => s + p.gross, 0)),
    discount: r2(periods.reduce((s, p) => s + p.discount, 0)),
    total: r2(periods.reduce((s, p) => s + p.total, 0)),
    couponMonthsUsed: periods.reduce((s, p) => s + p.couponMonthsUsed, 0),
  };
}

/**
 * Lo que aporta al mes una cuota, sin IVA (MRR): la cuota entre los meses que
 * cubre. Con un cupón de meses contados, cuenta el descuento de la cuota actual.
 */
export function monthlyNetOf(charge: SubscriptionCharge): {
  plan: number;
  addons: number;
  discount: number;
  total: number;
} {
  const m = charge.periodMonths;
  const planNet = charge.lines
    .filter((l) => l.kind === 'plan' || l.kind === 'extra_units')
    .reduce((s, l) => s + l.net, 0);
  const addonsNet = charge.lines.filter((l) => l.kind === 'addon').reduce((s, l) => s + l.net, 0);
  const plan = r2((planNet - charge.discountNet) / m);
  const addons = r2(addonsNet / m);
  return { plan, addons, discount: r2(charge.discountNet / m), total: r2(plan + addons) };
}
