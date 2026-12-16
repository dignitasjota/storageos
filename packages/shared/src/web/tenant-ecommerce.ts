import { roundAreaM2, unitSizeKey } from '../landing/unit-size';

import { safeEventLabel, tenantEventParams } from './tenant-events';

/**
 * Catálogo de eventos de la web de un negocio y sus datos de comercio
 * electrónico (GA4). Cada evento tiene su lista cerrada de parámetros: lo que
 * no está en ella no sale hacia Google, aunque alguien lo pase por error. Sin
 * datos personales: los textos pasan por `safeEventLabel`.
 *
 * Importes siempre sin IVA y sin fianza. El precio de un artículo es el de un
 * mes ya con el descuento; `quantity`, los meses que se pagan.
 */
const SIZE = ['unit_size', 'location'] as const;
const MONEY = ['value', 'currency', 'coupon'] as const;
const RENTAL = [
  'rental_period_months',
  'prepaid_months',
  'free_months',
  'monthly_rental_price',
] as const;
const PROMOTION = ['promotion_id', 'promotion_name', 'creative_slot'] as const;

export const TENANT_EVENTS = {
  // Recomendados por GA4
  view_item_list: ['item_list_id', 'facility_id'],
  select_item: ['item_list_id', 'facility_id'],
  view_item: [...MONEY, 'facility_id'],
  view_promotion: [...PROMOTION, 'coupon'],
  select_promotion: [...PROMOTION, 'coupon'],
  begin_checkout: [...MONEY, ...RENTAL, 'facility_id'],
  add_payment_info: ['payment_type', 'payment_provider'],
  generate_lead: ['contact_method', 'lead_source', 'promo', 'post_slug'],
  purchase: [
    ...MONEY,
    ...RENTAL,
    'transaction_id',
    'tax',
    'facility_id',
    'payment_method',
    'payment_provider',
  ],
  refund: ['transaction_id', 'value', 'currency'],
  // Propios del negocio
  click_whatsapp: ['contact_method'],
  click_phone: ['contact_method'],
  click_directions: [],
  reservation_started: ['facility_id'],
  reservation_completed: [...MONEY, ...RENTAL, 'facility_id'],
  contract_signed: [],
  payment_redirect: ['payment_method', 'payment_provider'],
  cta_reservar_click: SIZE,
  waitlist_notify_click: SIZE,
  calculator_recommendation_shown: ['unit_size'],
  calculator_preset: ['preset'],
  blog_cta_click: ['post_slug', 'cta_type', 'destination'],
} as const satisfies Record<string, readonly string[]>;

export type TenantEventName = keyof typeof TENANT_EVENTS;

/** Eventos con `items` (en el contenedor de GTM van dentro de `ecommerce`). */
const WITH_ITEMS: ReadonlySet<TenantEventName> = new Set<TenantEventName>([
  'view_item_list',
  'select_item',
  'view_item',
  'begin_checkout',
  'reservation_completed',
  'purchase',
]);

/** Artículo de GA4: un tamaño de trastero de un local, o un servicio. */
export interface Ga4Item {
  item_id: string;
  item_name: string;
  item_category: string;
  item_variant?: string;
  affiliation?: string;
  storage_size_m2?: number;
  price?: number;
  discount?: number;
  quantity?: number;
  coupon?: string;
}

/** Máximo de artículos por evento (GA4 admite 200). */
const MAX_ITEMS = 50;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Identificador de artículo, promoción u operación: no pasa por el filtro de
 * textos (un UUID puede parecer un teléfono), pero solo admite identificadores.
 */
export function safeEventId(value: string | null | undefined): string | undefined {
  return value && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value) ? value : undefined;
}

/** Artículo de un tamaño de trastero (o vivienda), con el precio sin IVA. */
export function tenantItem(input: {
  unitTypeId: string;
  name: string;
  areaM2?: number | null;
  /** Precio de un mes sin IVA, ya con el descuento. */
  price?: number | null;
  discount?: number | null;
  quantity?: number;
  coupon?: string | null;
  facilityName?: string | null;
  housing?: boolean;
}): Ga4Item {
  const area = roundAreaM2(input.areaM2);
  const facility = safeEventLabel(input.facilityName);
  return {
    item_id: unitSizeKey({ id: input.unitTypeId, areaM2: area }),
    item_name: safeEventLabel(input.name) ?? (input.housing ? 'Vivienda' : 'Trastero'),
    item_category: input.housing ? 'Viviendas' : 'Trasteros',
    ...(area != null ? { item_variant: `${area} m2`, storage_size_m2: area } : {}),
    ...(facility ? { affiliation: facility } : {}),
    ...(input.price != null ? { price: round2(input.price) } : {}),
    ...(input.discount ? { discount: round2(input.discount) } : {}),
    ...(input.coupon && safeEventId(input.coupon) ? { coupon: input.coupon } : {}),
    quantity: input.quantity ?? 1,
  };
}

/** Local de la web: lo que hace falta para sus artículos. */
export interface TenantItemFacility {
  id: string;
  publicSlug: string | null;
  name: string;
  unitTypes: {
    id: string;
    name: string;
    areaM2: number | null;
    priceMonthly: number;
    taxRate: number;
  }[];
}

/** Identificador público del local. */
export function tenantFacilityId(f: { id: string; publicSlug: string | null }): string {
  return f.publicSlug ?? f.id;
}

export function facilityItem(
  f: TenantItemFacility,
  type: TenantItemFacility['unitTypes'][number],
): Ga4Item {
  return tenantItem({
    unitTypeId: type.id,
    name: type.name,
    areaM2: type.areaM2,
    price: type.priceMonthly,
    facilityName: f.name,
    housing: type.taxRate === 0,
  });
}

export function facilityItems(facilities: TenantItemFacility[]): Ga4Item[] {
  return facilities.flatMap((f) => f.unitTypes.map((t) => facilityItem(f, t))).slice(0, MAX_ITEMS);
}

/**
 * A qué tamaño lleva un enlace de reserva (`/book/<slug>?facilityId=…` o
 * `/reservar/<centro>?unitTypeId=…&areaM2=…`) y si trae un cupón; null si no es
 * un enlace de reserva. La lista de espera no es elegir un tamaño.
 */
export function parseBookingLink(
  href: string,
  base: string,
  facilities: TenantItemFacility[],
): { facility: TenantItemFacility | null; item: Ga4Item | null; coupon: string | null } | null {
  const url = /^([a-z][a-z0-9+.-]*:)?\/\//i.test(href) ? href : `${base}${href}`;
  const m = /^[^?#]*?\/\/[^/?#]+(\/[^?#]*)?(?:\?([^#]*))?/.exec(url);
  const path = m?.[1] ?? '';
  const route = /^\/(?:book\/[^/]+|reservar(?:\/([^/]+))?)(?:\/l\/[a-z]+)?\/?$/.exec(path);
  if (!route) return null;
  const query = new Map<string, string>();
  for (const part of (m?.[2] ?? '').split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    try {
      query.set(part.slice(0, eq), decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')));
    } catch {
      /* parámetro mal escrito: se ignora */
    }
  }
  const centro = route[1] && route[1] !== 'l' ? route[1] : null;
  const facility =
    facilities.find(
      (f) => f.id === query.get('facilityId') || (!!centro && f.publicSlug === centro),
    ) ?? (facilities.length === 1 ? facilities[0]! : null);
  const typeId = query.get('unitTypeId');
  const area = roundAreaM2(query.get('areaM2'));
  const options = (facility?.unitTypes ?? []).filter((t) => t.id === typeId);
  const type = options.find((t) => roundAreaM2(t.areaM2) === area) ?? options[0];
  return {
    facility,
    item: facility && type && query.get('waitlist') !== '1' ? facilityItem(facility, type) : null,
    coupon: safeEventId(query.get('coupon')) ?? null,
  };
}

export type TenantEventPayload = Record<string, string | number | boolean | Ga4Item[]>;

const ID_PARAMS = new Set(['transaction_id', 'facility_id', 'promotion_id', 'coupon', 'currency']);

/**
 * Datos que salen hacia GA4 para un evento: solo los parámetros de su lista,
 * limpios, y los artículos si los lleva.
 */
export function tenantEventPayload(
  name: TenantEventName,
  params: Record<string, string | number | boolean | null | undefined> = {},
  items?: Ga4Item[],
): TenantEventPayload {
  const allowed = TENANT_EVENTS[name] as readonly string[];
  const out: TenantEventPayload = {};
  const rest: Record<string, string | number | boolean | null | undefined> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!allowed.includes(k)) continue;
    if (ID_PARAMS.has(k)) {
      const id = typeof v === 'string' ? safeEventId(v) : undefined;
      if (id) out[k] = id;
    } else rest[k] = v;
  }
  Object.assign(out, tenantEventParams(rest));
  if (WITH_ITEMS.has(name) && items?.length) out.items = items.slice(0, MAX_ITEMS);
  return out;
}

/** Compra (primer cobro de una contratación) lista para GA4. */
export type TenantPurchase = TenantEventPayload & {
  transaction_id: string;
  value: number;
  currency: string;
};

/** Línea de la factura del primer pago, en céntimos. */
export interface PurchaseLine {
  kind: 'rent' | 'service' | 'deposit';
  netCents: number;
  taxCents: number;
}

/**
 * De qué es cada línea de la primera factura. La fianza nunca cuenta como
 * ingreso (hoy va en su justificante aparte; en facturas antiguas, en una
 * línea).
 */
export function purchaseLineKind(description: string): PurchaseLine['kind'] {
  if (/^fianza/i.test(description)) return 'deposit';
  return /protecci|seguro/i.test(description) ? 'service' : 'rent';
}

/**
 * `purchase` de una contratación a partir de su primera factura. `value` es la
 * suma de los artículos (alquiler con su descuento y servicios), sin IVA ni
 * fianza. `months`: meses que cubre el primer pago, o null si es un pago
 * prorrateado.
 */
export function tenantPurchase(args: {
  transactionId: string;
  currency: string;
  lines: PurchaseLine[];
  unit: { typeId: string; typeName: string; areaM2: number | null; housing: boolean };
  facility: { id: string; publicSlug: string | null; name: string };
  /** Cuota mensual sin IVA, sin el descuento de este pago. */
  monthlyPrice: number;
  months: number | null;
  freeMonths: number;
  coupon: string | null;
  paymentMethod?: string;
  paymentProvider?: string;
}): TenantPurchase {
  const sum = (kind: PurchaseLine['kind'], key: 'netCents' | 'taxCents') =>
    args.lines.filter((l) => l.kind === kind).reduce((s, l) => s + l[key], 0);
  const rent = sum('rent', 'netCents');
  const service = sum('service', 'netCents');
  const tax = sum('rent', 'taxCents') + sum('service', 'taxCents');
  const free = args.months ? Math.min(Math.max(0, args.freeMonths), args.months - 1) : 0;
  const paidMonths = args.months ? args.months - free : null;
  // Por meses solo si reparte exacto: `price × quantity` debe sumar `value`.
  const quantity = paidMonths && rent % paidMonths === 0 ? paidMonths : 1;
  const price = rent / quantity / 100;
  const list = args.monthlyPrice;
  const items: Ga4Item[] = [
    tenantItem({
      unitTypeId: args.unit.typeId,
      name: args.unit.typeName,
      areaM2: args.unit.areaM2,
      housing: args.unit.housing,
      facilityName: args.facility.name,
      coupon: args.coupon,
      price,
      discount: quantity === paidMonths && list > price ? list - price : null,
      quantity,
    }),
  ];
  if (service > 0) {
    items.push({
      item_id: 'proteccion',
      item_name: 'Protección de contenido',
      item_category: 'Servicios',
      price: service / 100,
      quantity: 1,
    });
  }
  return tenantEventPayload(
    'purchase',
    {
      transaction_id: args.transactionId,
      value: (rent + service) / 100,
      tax: tax / 100,
      currency: args.currency,
      coupon: args.coupon,
      facility_id: tenantFacilityId(args.facility),
      monthly_rental_price: round2(list),
      ...(args.months
        ? { rental_period_months: args.months, prepaid_months: paidMonths, free_months: free }
        : {}),
      payment_method: args.paymentMethod,
      payment_provider: args.paymentProvider,
    },
    items,
  ) as TenantPurchase;
}

/**
 * Parte sin IVA de lo devuelto, en proporción al `value` de la compra dentro
 * del total de la factura.
 */
export function refundValue(args: {
  refunded: number;
  invoiceTotal: number;
  purchaseValue: number;
}): number {
  if (args.invoiceTotal <= 0) return 0;
  const share = Math.min(1, Math.max(0, args.refunded / args.invoiceTotal));
  return round2(args.purchaseValue * share);
}
