// ============================================================================
// Propuestas de cuota (simulador del super admin, comerciales y leads)
//
// Una propuesta guarda lo que se le ofrece al tenant (plan, ciclo, extras y
// cupón) con los precios del momento («foto»). Decisión del dueño
// (2026-12-04): se ACEPTA solo cuando el tenant pulsa «Aceptar la propuesta» o
// contrata exactamente lo propuesto; al aceptarla se le asigna todo a la
// suscripción, se cobre por donde se cobre. Las caducadas pasan a «Caducada» y
// enviar otra al mismo tenant deja la anterior «Sustituida».
// ============================================================================

import type { QuoteOfferSentCatalog } from './coupon-tools';

/** Lo que se propone, comparable con lo que tiene la suscripción. */
export interface QuoteOfferState {
  planId: string;
  cycle: 'monthly' | 'yearly';
  /** Cupón (null = sin cupón). */
  couponCode: string | null;
  /** Extras con su cantidad (sin los que ya incluye el plan ni los internos). */
  addons: { addonId: string; quantity: number }[];
}

/**
 * Foto de la propuesta al enviarla: los precios con los que se calculó (se
 * respetan al aceptarla, aunque el catálogo cambie mientras vale) y lo que el
 * tenant tenía entonces (para no darla por aceptada sola si ya lo tenía).
 */
export interface QuoteOfferSnapshot {
  version: 1;
  planId: string;
  planName: string;
  cycle: 'monthly' | 'yearly';
  /** Precios de lista del plan con los que se calculó. */
  planPriceMonthly: number;
  planPriceYearly: number | null;
  extraUnits: { quantity: number; unitPrice: number } | null;
  /** Extras que se cobran (sin los incluidos en el plan). */
  addons: { addonId: string; name: string; quantity: number; unitPrice: number }[];
  /** Extras elegidos que el plan ya incluye (no se cobran ni se contratan). */
  includedAddonIds: string[];
  /**
   * Tramo de domiciliaciones SEPA con el que se calculó (clientes domiciliados y
   * suplemento al mes). Falta en las anteriores al 2026-12-05.
   */
  sepaMandates?: { count: number; amount: number } | null;
  coupon: {
    code: string;
    discountType: 'percentage' | 'fixed';
    discountValue: number;
    /** Meses que dura el descuento (null = siempre). */
    months: number | null;
  } | null;
  /** Desglose y totales que se enviaron. */
  lines: { label: string; amount: number }[];
  discount: number;
  total: number;
  /** Cuota cuando se acaba el cupón (null si no acaba o no hay cupón). */
  totalAfterCoupon: number | null;
  /** Lo que tenía el tenant al enviarla (null = lead sin cuenta). */
  from: QuoteOfferState | null;
  /**
   * El catálogo al enviarla (precio de lista del plan y de los extras, plan
   * público). Para avisar si cambia mientras está abierta. Falta en las
   * anteriores al 2026-12-04.
   */
  catalog?: QuoteOfferSentCatalog;
}

/** Clave estable de un estado (orden de los extras indiferente). */
function stateKey(s: QuoteOfferState): string {
  const addons = s.addons
    .filter((a) => a.quantity > 0)
    .map((a) => `${a.addonId}:${a.quantity}`)
    .sort()
    .join(',');
  return [s.planId, s.cycle, (s.couponCode ?? '').toUpperCase(), addons].join('|');
}

/** ¿Son iguales dos estados (plan, ciclo, cupón y extras con su cantidad)? */
export function quoteStatesEqual(a: QuoteOfferState, b: QuoteOfferState): boolean {
  return stateKey(a) === stateKey(b);
}

/**
 * ¿Se da por aceptada sola esta propuesta? Solo si el tenant tiene ahora
 * exactamente lo propuesto y NO lo tenía ya al enviarla (una renovación de lo
 * de siempre no es aceptar nada).
 */
export function quoteOfferContracted(
  offer: QuoteOfferState,
  current: QuoteOfferState,
  from: QuoteOfferState | null,
): boolean {
  if (!quoteStatesEqual(offer, current)) return false;
  return !from || !quoteStatesEqual(offer, from);
}

const money = (n: number) =>
  n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2 });

/** Texto de la duración del descuento («los 3 primeros meses», «siempre»…). */
export function quoteCouponDurationText(months: number | null): string {
  if (months == null) return 'mientras tengas el plan';
  if (months === 1) return 'el primer mes';
  return `los ${months} primeros meses`;
}

/** Lo mínimo del resultado del simulador que necesita el correo. */
export interface QuoteEmailInput {
  cycle: 'monthly' | 'yearly';
  lines: { label: string; amount: number }[];
  couponCode: string | null;
  discount: number;
  couponMonths: number | null;
  totalAfterCoupon: number | null;
  base: number;
  vat: number;
  taxRate: number;
  total: number;
  monthlyEquivalent: number;
  yearlySaving: number | null;
}

/**
 * Líneas del correo de una propuesta (Markdown sencillo de los correos del
 * panel admin): el desglose, cuánto dura el descuento y qué se paga después, y
 * hasta cuándo vale. La usan el correo al tenant y el correo al lead.
 */
export function quoteOfferEmailLines(
  q: QuoteEmailInput,
  opts: { expiresAt: Date | null } = { expiresAt: null },
): string[] {
  const period = q.cycle === 'yearly' ? 'al año' : 'al mes';
  const out: string[] = [
    ...q.lines.map((l) => `- ${l.label}: ${money(l.amount)}`),
    ...(q.discount > 0 && q.couponCode
      ? [
          `- Cupón ${q.couponCode} (${quoteCouponDurationText(q.couponMonths)}): -${money(q.discount)}`,
        ]
      : []),
    '',
    `Base: ${money(q.base)} · IVA (${q.taxRate} %): ${money(q.vat)}`,
    `**Total: ${money(q.total)} ${period}**${q.cycle === 'yearly' ? ` (${money(q.monthlyEquivalent)} al mes)` : ''}`,
  ];
  if (q.discount > 0 && q.totalAfterCoupon != null && q.totalAfterCoupon !== q.total) {
    out.push(
      q.cycle === 'yearly'
        ? `Cuando se acabe el descuento, la cuota será de ${money(q.totalAfterCoupon)} al año.`
        : `Cuando se acabe el descuento, la cuota será de ${money(q.totalAfterCoupon)} al mes.`,
    );
  }
  if (q.yearlySaving) out.push(`Ahorras ${money(q.yearlySaving)} frente a pagar mes a mes.`);
  if (opts.expiresAt) {
    out.push(
      '',
      `La propuesta vale hasta el ${opts.expiresAt.toLocaleDateString('es-ES', {
        timeZone: 'Europe/Madrid',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })}.`,
    );
  }
  return out;
}

/** Propuesta abierta tal y como la ve el tenant en Suscripción. */
export interface TenantQuoteOfferDto {
  id: string;
  planId: string;
  planName: string;
  cycle: 'monthly' | 'yearly';
  /** Desglose (con IVA si los precios son «+IVA»). */
  lines: { label: string; amount: number }[];
  couponCode: string | null;
  discount: number;
  couponMonths: number | null;
  total: number;
  totalAfterCoupon: number | null;
  expiresAt: string | null;
  createdAt: string;
  /** Ya no se puede aceptar y por qué (null si aún vale). */
  unavailable: string | null;
}

/**
 * Punto de partida del simulador para un tenant (`GET /admin/quote/start`): lo
 * que tiene hoy, para que la propuesta parta de su cuota real.
 */
export interface AdminQuoteStartDto {
  tenantId: string;
  tenantName: string;
  planId: string | null;
  cycle: 'monthly' | 'yearly';
  /** Trasteros que cuentan para un plan por trastero. */
  units: number;
  /** Sus extras (sin los internos ni los suspendidos), también los retirados del catálogo. */
  addons: {
    addonId: string;
    name: string;
    quantity: number;
    /** Precio congelado por unidad al mes. */
    unitPrice: number;
    /** Sigue en el catálogo. */
    inCatalog: boolean;
  }[];
  /** Cupón que tiene asignado (lo conserva si la propuesta no trae otro). */
  couponCode: string | null;
  /** Clientes domiciliados (mandatos SEPA activos) que tiene hoy. */
  sepaMandates?: number;
}

/**
 * Precio que se cobra al aceptar una propuesta (decisión M1 del dueño): el
 * menor entre el de la foto y el que tiene hoy el catálogo. Si el catálogo ha
 * subido mientras valía se respeta la foto (decisión 23); si ha bajado, se
 * cobra el precio de hoy. Sin precio de foto (propuestas antiguas), el de hoy.
 * `null` = sin precio (p. ej. plan sin pago anual: pasa `null`, no 0).
 */
export function acceptedOfferPrice(
  snapshot: number | null | undefined,
  current: number | null | undefined,
): number | null {
  const snap = snapshot == null || !Number.isFinite(snapshot) ? null : snapshot;
  const now = current == null || !Number.isFinite(current) ? null : current;
  if (snap == null) return now;
  if (now == null) return snap;
  return Math.min(snap, now);
}
