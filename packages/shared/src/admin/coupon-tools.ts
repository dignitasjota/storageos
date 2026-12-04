/**
 * Mejoras de cupones, propuestas y comisiones del panel admin (2026-12-04,
 * mejoras 2, 3 y 7): estado real de un cupón y sus filtros, origen de un canje
 * y vía de un cobro, por qué una propuesta abierta deja de valer y qué ha
 * cambiado en el catálogo desde que se envió, y el porcentaje efectivo de la
 * comisión. Funciones puras (las usan el API, la web y sus pruebas).
 */

// ---------------------------------------------------------------------------
// Cupones
// ---------------------------------------------------------------------------

/** Estado real de un cupón: si hoy se puede canjear y, si no, por qué. */
export type CouponStatus = 'active' | 'inactive' | 'expired' | 'exhausted' | 'scheduled';

export const COUPON_STATUS_LABELS: Record<CouponStatus, string> = {
  active: 'Activo',
  inactive: 'Inactivo',
  expired: 'Caducado',
  exhausted: 'Agotado',
  scheduled: 'Aún no vale',
};

export interface CouponStatusFields {
  isActive: boolean;
  validFrom: string | null;
  validUntil: string | null;
  maxUses: number | null;
  usedCount: number;
}

/**
 * Inactivo manda sobre lo demás (lo ha apagado alguien); después caducado,
 * agotado y «aún no vale» (con fecha de inicio en el futuro).
 */
export function couponStatusOf(c: CouponStatusFields, now: Date = new Date()): CouponStatus {
  const t = now.getTime();
  if (!c.isActive) return 'inactive';
  if (c.validUntil && new Date(c.validUntil).getTime() < t) return 'expired';
  if (c.maxUses != null && c.usedCount >= c.maxUses) return 'exhausted';
  if (c.validFrom && new Date(c.validFrom).getTime() > t) return 'scheduled';
  return 'active';
}

export interface CouponFilter {
  /** Busca en el código (sin distinguir mayúsculas). */
  search?: string;
  status?: CouponStatus | 'all';
  type?: 'percentage' | 'fixed' | 'all';
  /** Solo los que pueden usar los comerciales. */
  salesOnly?: boolean;
  /** Solo los que tiene asignados algún tenant. */
  assignedOnly?: boolean;
}

/** Filtra la lista de cupones de la pantalla (buscador y filtros). */
export function filterCoupons<
  T extends CouponStatusFields & {
    code: string;
    discountType: string;
    salesAllowed: boolean;
    assignedTenants: number;
  },
>(list: T[], f: CouponFilter, now: Date = new Date()): T[] {
  const q = (f.search ?? '').trim().toUpperCase().replace(/\s+/g, '');
  return list.filter((c) => {
    if (q && !c.code.toUpperCase().includes(q)) return false;
    if (f.status && f.status !== 'all' && couponStatusOf(c, now) !== f.status) return false;
    if (f.type && f.type !== 'all' && c.discountType !== f.type) return false;
    if (f.salesOnly && !c.salesAllowed) return false;
    if (f.assignedOnly && c.assignedTenants === 0) return false;
    return true;
  });
}

/**
 * Código para la copia de un cupón («Duplicar»): el mismo con `-2`, `-3`…
 * (el primero libre), sin pasar de 60 caracteres.
 */
export function duplicateCouponCode(code: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((c) => c.toUpperCase()));
  const base = code.toUpperCase().replace(/-\d+$/, '');
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 60 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base.slice(0, 54)}-${Date.now().toString(36).slice(-5).toUpperCase()}`;
}

/** Cómo se canjeó un cupón (lo guarda `platform_coupon_redemptions.source`). */
export type CouponRedemptionSource = 'admin' | 'self' | 'offer' | 'manual' | 'stripe';

export const COUPON_REDEMPTION_SOURCE_LABELS: Record<CouponRedemptionSource, string> = {
  admin: 'Asignado desde su estado de cuenta',
  self: 'Lo aplicó el tenant en Suscripción',
  offer: 'Al aceptar una propuesta',
  manual: 'Al registrar un pago a mano',
  stripe: 'Al pagar con Stripe',
};

export function couponRedemptionSourceLabel(source: string): string {
  return COUPON_REDEMPTION_SOURCE_LABELS[source as CouponRedemptionSource] ?? 'Canjeado';
}

/** Vía de un cobro de la cuota (`tenant_subscription_payments.provider`). */
export const SAAS_PAYMENT_VIA_LABELS: Record<string, string> = {
  stripe: 'Tarjeta (Stripe)',
  sepa: 'Domiciliación SEPA',
  redsys: 'Tarjeta o Bizum (Redsys)',
  bank_transfer: 'Transferencia',
  cash: 'Efectivo',
  paypal: 'PayPal',
  other: 'Otra forma',
  coupon: 'Cuota a 0 € por el cupón',
  manual: 'Pago a mano',
};

export function saasPaymentViaLabel(provider: string): string {
  return SAAS_PAYMENT_VIA_LABELS[provider] ?? provider;
}

/** Un canje de cupón para calcular su resultado. */
export interface CouponOutcomeItem {
  /** No había pagado nada antes de canjearlo (cliente captado por el cupón). */
  captured: boolean;
  /** El descuento ya acabó (por sus meses, o se le quitó o se cambió por otro). */
  ended: boolean;
  /** Sigue pagando la cuota hoy. */
  paying: boolean;
}

export interface CouponOutcome {
  tenants: number;
  captured: number;
  /** Tenants a los que ya se les acabó el descuento. */
  ended: number;
  /** De esos, cuántos siguen pagando. */
  stillPaying: number;
  /** % de los que siguen pagando entre los que acabaron (null sin ninguno). */
  retentionPct: number | null;
}

/** Resultado de un cupón: captados, a cuántos se les acabó y cuántos siguen pagando. */
export function couponOutcome(items: CouponOutcomeItem[]): CouponOutcome {
  const ended = items.filter((i) => i.ended);
  const stillPaying = ended.filter((i) => i.paying).length;
  return {
    tenants: items.length,
    captured: items.filter((i) => i.captured).length,
    ended: ended.length,
    stillPaying,
    retentionPct: ended.length > 0 ? Math.round((stillPaying / ended.length) * 1000) / 10 : null,
  };
}

// ---------------------------------------------------------------------------
// Propuestas abiertas que dejan de valer
// ---------------------------------------------------------------------------

export type QuoteOfferInvalidReason =
  | 'plan_inactive'
  | 'coupon_missing'
  | 'coupon_inactive'
  | 'coupon_expired'
  | 'coupon_exhausted'
  | 'coupon_not_for_plan'
  | 'coupon_already_used';

export const QUOTE_OFFER_INVALID_LABELS: Record<QuoteOfferInvalidReason, string> = {
  plan_inactive: 'El plan propuesto ya no se ofrece',
  coupon_missing: 'El cupón de la propuesta ya no existe',
  coupon_inactive: 'El cupón de la propuesta se ha desactivado',
  coupon_expired: 'El cupón de la propuesta ha caducado',
  coupon_exhausted: 'El cupón de la propuesta se ha agotado',
  coupon_not_for_plan: 'El cupón ya no vale para el plan propuesto',
  coupon_already_used: 'El cupón solo se podía canjear una vez y ya lo usó',
};

export function quoteOfferInvalidLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return QUOTE_OFFER_INVALID_LABELS[reason as QuoteOfferInvalidReason] ?? 'Ya no se puede aceptar';
}

export interface QuoteOfferValidityInput {
  plan: { id: string; isActive: boolean } | null;
  /** Plan que tiene hoy el tenant (null = lead sin cuenta): el suyo sigue valiendo. */
  tenantPlanId: string | null;
  /** La propuesta lleva cupón. */
  couponCode: string | null;
  coupon: {
    id: string;
    isActive: boolean;
    validUntil: Date | null;
    maxUses: number | null;
    usedCount: number;
    planIds: string[];
    oncePerTenant: boolean;
  } | null;
  /** El tenant ya tiene ese cupón asignado (lo conserva aunque caduque: decisión 4). */
  couponAssigned: boolean;
  /** El tenant ya lo canjeó antes (gasta un uso solo la primera vez). */
  couponRedeemed: boolean;
  now?: Date;
}

/**
 * Por qué una propuesta abierta ya no se puede aceptar (null si aún vale), con
 * las mismas reglas que la aceptación: el plan tiene que seguir activo (salvo
 * que sea el que ya tiene) y el cupón, canjeable. Un precio que cambia no la
 * invalida: al aceptarla se respeta el de la foto (decisión 23).
 */
export function quoteOfferInvalidReason(
  i: QuoteOfferValidityInput,
): QuoteOfferInvalidReason | null {
  const now = (i.now ?? new Date()).getTime();
  if (!i.plan || (!i.plan.isActive && i.plan.id !== i.tenantPlanId)) return 'plan_inactive';
  if (!i.couponCode) return null;
  if (!i.coupon) return 'coupon_missing';
  const c = i.coupon;
  if (c.planIds.length > 0 && !c.planIds.includes(i.plan.id)) return 'coupon_not_for_plan';
  if (i.couponAssigned) return null;
  if (!c.isActive) return 'coupon_inactive';
  if (c.validUntil && c.validUntil.getTime() < now) return 'coupon_expired';
  if (i.couponRedeemed && c.oncePerTenant) return 'coupon_already_used';
  if (!i.couponRedeemed && c.maxUses != null && c.usedCount >= c.maxUses) return 'coupon_exhausted';
  return null;
}

/** Un cambio del catálogo desde que se envió una propuesta. */
export interface QuoteOfferCatalogChange {
  kind: 'plan_price' | 'addon_price' | 'plan_hidden';
  label: string;
  /** Precio de la propuesta y el de hoy (null en `plan_hidden`). */
  from: number | null;
  to: number | null;
}

export interface QuoteOfferCatalogInput {
  cycle: 'monthly' | 'yearly';
  /**
   * El catálogo al enviarla (`QuoteOfferSnapshot.catalog`). null en las
   * propuestas anteriores al 2026-12-04: no se sabe qué había, no se avisa.
   */
  sent: QuoteOfferSentCatalog | null;
  plan: { name: string; isPublic: boolean; priceMonthly: number; priceYearly: number | null };
  /** Precio de hoy de cada extra de la propuesta (por id). */
  addonPrices: Map<string, number>;
}

/** Lo que valían en el catálogo el plan y los extras al enviar la propuesta. */
export interface QuoteOfferSentCatalog {
  planPriceMonthly: number;
  planPriceYearly: number | null;
  planPublic: boolean;
  addons: { addonId: string; name: string; price: number }[];
}

/**
 * Lo que ha cambiado en el catálogo desde que se envió (precio del plan, de un
 * extra, plan que ha pasado a oculto). La propuesta sigue valiendo con los
 * precios de la foto (decisión 23): se avisa a quien la envió por si conviene
 * mandar otra (sobre todo si el catálogo ha bajado y la propuesta ya no es la
 * mejor opción).
 */
export function quoteOfferCatalogChanges(i: QuoteOfferCatalogInput): QuoteOfferCatalogChange[] {
  const out: QuoteOfferCatalogChange[] = [];
  const s = i.sent;
  if (!s) return out;
  const from = i.cycle === 'yearly' ? s.planPriceYearly : s.planPriceMonthly;
  const to = i.cycle === 'yearly' ? i.plan.priceYearly : i.plan.priceMonthly;
  if (from != null && to != null && Math.round(from * 100) !== Math.round(to * 100)) {
    out.push({
      kind: 'plan_price',
      label: `Precio del plan ${i.plan.name} (${i.cycle === 'yearly' ? 'al año' : 'al mes'})`,
      from,
      to,
    });
  }
  for (const a of s.addons) {
    const now = i.addonPrices.get(a.addonId);
    if (now != null && Math.round(now * 100) !== Math.round(a.price * 100)) {
      out.push({
        kind: 'addon_price',
        label: `Precio del extra ${a.name}`,
        from: a.price,
        to: now,
      });
    }
  }
  if (s.planPublic && !i.plan.isPublic) {
    out.push({
      kind: 'plan_hidden',
      label: `El plan ${i.plan.name} ya no se ve en la web`,
      from: null,
      to: null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comisiones
// ---------------------------------------------------------------------------

/** % de comisión efectivo (comisión neta / cobrado neto), con dos decimales; null sin cobros. */
export function applicationFeeEffectivePct(fee: number, collected: number): number | null {
  if (!(collected > 0)) return null;
  return Math.round((fee / collected) * 10000) / 100;
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

/** Resultado de un cupón (columna y CSV de la pantalla de Cupones). */
export interface PlatformCouponResultsDto extends CouponOutcome {
  /** Descuento concedido en los cobros (neto de anulados y devueltos). */
  discountTotal: number;
}

/** Un tenant que tiene un cupón asignado ahora. */
export interface PlatformCouponTenantDto {
  tenantId: string;
  tenantName: string;
  planName: string;
  /** Cómo paga su cuota: `stripe`, `sepa`, `redsys` o `manual`. */
  billingMode: string;
  tenantStatus: string;
  assignedAt: string | null;
  /** Desde cuándo descuenta (null = desde su próxima cuota). */
  startsAt: string | null;
  /** Meses de descuento (null = siempre). */
  months: number | null;
  /** Hasta cuándo descuenta (null = siempre o aún sin empezar). */
  endsAt: string | null;
  /** Ya no descuenta (se le acabaron los meses o no vale para su plan). */
  finished: boolean;
  /** Lo que le descuenta al mes ahora, sin IVA. */
  monthlyDiscount: number;
  /** Cómo lo canjeó. */
  source: CouponRedemptionSource | null;
}

export interface PlatformCouponTenantsDto {
  items: PlatformCouponTenantDto[];
  /** Suma de lo que descuenta al mes a todos ellos, sin IVA. */
  monthlyDiscount: number;
}

/** Un cobro de la cuota con el cupón aplicado. */
export interface PlatformCouponPaymentDto {
  id: string;
  tenantId: string;
  tenantName: string;
  /** Vía del cobro (`tenant_subscription_payments.provider`). */
  provider: string;
  amount: number;
  discount: number;
  paidAt: string | null;
  status: string;
  /** Anulado o devuelto (su descuento ya no cuenta). */
  reversed: boolean;
}

/**
 * Vista previa de asignar un cupón a un tenant (estado de cuenta) o de
 * aplicarlo él mismo (Suscripción): lo que pagaría en su próxima cuota.
 */
export interface SubscriptionCouponPreviewDto {
  code: string;
  discountType: 'percentage' | 'fixed';
  discountValue: number;
  /** Meses de descuento (null = siempre). */
  months: number | null;
  cycle: 'monthly' | 'yearly';
  /** Cuota del plan (con trasteros de más) sin el cupón y con él, con IVA. */
  before: number;
  after: number;
  discount: number;
  /** Cupón que tiene ahora y que este sustituiría (null si no tiene). */
  replaces: string | null;
  /** Ya lo tiene asignado. */
  alreadyAssigned: boolean;
}
