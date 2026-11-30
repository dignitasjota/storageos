/**
 * Página `/precios` de la web de un negocio (SEO web D2): tamaños de cada local
 * con su precio al mes con el IVA real del tipo, su disponibilidad y su fianza,
 * y las preguntas de precio que se pueden responder con datos. Funciones puras:
 * la web solo traduce y formatea. Nada se escribe si el dato no existe.
 */

import { sortUnitTypesBySize } from './unit-type-sizes';

/** Pocos libres («quedan N»): igual que el aviso de urgencia de las plantillas. */
export const PRICES_FEW_THRESHOLD = 2;

export interface PricesPageUnitTypeInput {
  id: string;
  name: string;
  available: number;
  /** Sin IVA. */
  priceMonthly: number;
  /** % de IVA del alquiler (21; 0 en viviendas, exentas). */
  taxRate: number;
  areaM2: number | null;
  /** Fianza del tamaño (sin IVA: no lleva). 0 o ausente: sin fianza por defecto. */
  depositAmount?: number;
}

export interface PricesPageFacilityInput {
  id: string;
  name: string;
  city: string | null;
  publicSlug: string | null;
  unitTypes: PricesPageUnitTypeInput[];
}

export type PricesPageRowStatus = 'available' | 'few' | 'sold_out';

export interface PricesPageRow {
  unitTypeId: string;
  name: string;
  areaM2: number | null;
  /** Precio al mes con el IVA del tipo, redondeado al céntimo. */
  grossMonthly: number;
  taxRate: number;
  available: number;
  status: PricesPageRowStatus;
  /** Fianza del tamaño, o null si no tiene. */
  depositAmount: number | null;
}

export interface PricesPageGroup {
  facilityId: string;
  facilityName: string;
  city: string | null;
  publicSlug: string | null;
  /** Tamaños de menos a más m²; los que no tienen medidas, al final. */
  rows: PricesPageRow[];
}

/** Precio al mes con IVA, redondeado al céntimo (como la factura). */
export function grossMonthlyPrice(priceMonthly: number, taxRate: number): number {
  const cents = Math.round(priceMonthly * 100);
  return Math.round(cents * (1 + taxRate / 100)) / 100;
}

function rowStatus(available: number): PricesPageRowStatus {
  if (available <= 0) return 'sold_out';
  return available <= PRICES_FEW_THRESHOLD ? 'few' : 'available';
}

/** Un grupo por local con tamaños; los locales sin tamaños no salen. */
export function pricesPageGroups(facilities: PricesPageFacilityInput[]): PricesPageGroup[] {
  return facilities
    .filter((f) => f.unitTypes.length > 0)
    .map((f) => ({
      facilityId: f.id,
      facilityName: f.name,
      city: f.city,
      publicSlug: f.publicSlug,
      rows: sortUnitTypesBySize(f.unitTypes).map((u) => ({
        unitTypeId: u.id,
        name: u.name,
        areaM2: u.areaM2 != null && u.areaM2 > 0 ? u.areaM2 : null,
        grossMonthly: grossMonthlyPrice(u.priceMonthly, u.taxRate),
        taxRate: u.taxRate,
        available: Math.max(0, u.available),
        status: rowStatus(u.available),
        depositAmount: u.depositAmount != null && u.depositAmount > 0 ? u.depositAmount : null,
      })),
    }));
}

export interface PricesPageSummary {
  facilityCount: number;
  /** Ciudades distintas de los locales con tamaños, en su orden. */
  cities: string[];
  sizeCount: number;
  /** Tamaños con algún trastero libre. */
  availableSizeCount: number;
  soldOutCount: number;
  minPrice: number;
  maxPrice: number;
  /** m² del tamaño más pequeño y del más grande (null si ninguno tiene medidas). */
  minArea: number | null;
  maxArea: number | null;
  /** Precio por m² más bajo (solo tamaños con medidas). */
  minPricePerM2: number | null;
  /** Mismo IVA (> 0) en todos los tamaños; null si varía o hay exentos. */
  sharedTaxRate: number | null;
  /** Algún tamaño exento de IVA (viviendas). */
  anyExempt: boolean;
  minDeposit: number | null;
  maxDeposit: number | null;
  /** Tamaños que llevan fianza. */
  depositSizeCount: number;
}

/** Resumen de todos los tamaños, o null si no hay ninguno. */
export function pricesPageSummary(groups: PricesPageGroup[]): PricesPageSummary | null {
  const rows = groups.flatMap((g) => g.rows);
  if (rows.length === 0) return null;
  const prices = rows.map((r) => r.grossMonthly);
  const areas = rows.map((r) => r.areaM2).filter((a): a is number => a != null);
  const perM2 = rows
    .filter((r): r is PricesPageRow & { areaM2: number } => r.areaM2 != null)
    .map((r) => Math.round((r.grossMonthly / r.areaM2) * 100) / 100);
  const deposits = rows.map((r) => r.depositAmount).filter((d): d is number => d != null);
  const taxRates = [...new Set(rows.map((r) => r.taxRate))];
  const cities = [
    ...new Set(groups.map((g) => g.city).filter((c): c is string => !!c && !!c.trim())),
  ];
  return {
    facilityCount: groups.length,
    cities,
    sizeCount: rows.length,
    availableSizeCount: rows.filter((r) => r.status !== 'sold_out').length,
    soldOutCount: rows.filter((r) => r.status === 'sold_out').length,
    minPrice: Math.min(...prices),
    maxPrice: Math.max(...prices),
    minArea: areas.length > 0 ? Math.min(...areas) : null,
    maxArea: areas.length > 0 ? Math.max(...areas) : null,
    minPricePerM2: perM2.length > 0 ? Math.min(...perM2) : null,
    sharedTaxRate: taxRates.length === 1 && taxRates[0]! > 0 ? taxRates[0]! : null,
    anyExempt: rows.some((r) => r.taxRate === 0),
    minDeposit: deposits.length > 0 ? Math.min(...deposits) : null,
    maxDeposit: deposits.length > 0 ? Math.max(...deposits) : null,
    depositSizeCount: deposits.length,
  };
}

/** Condiciones del negocio que constan en sus datos (las del contrato de trastero). */
export interface PricesPageConditions {
  /** La baja surte efecto a final de mes (trasteros). */
  moveOutEndOfMonth: boolean;
  /** Días máximos para devolver la fianza tras entregar el trastero. */
  depositReturnDays: number;
}

export type PricesFaqKind = 'cost' | 'vat' | 'deposit' | 'deposit_return' | 'move_out' | 'sold_out';

/** Una pregunta de precio con las cifras de su respuesta (la web la traduce). */
export interface PricesFaqItem {
  kind: PricesFaqKind;
  /** Solo cifras y textos que salen de los datos. */
  values: Record<string, number | string | boolean>;
}

/**
 * Preguntas de precio que se pueden responder con datos ciertos. Cada una sale
 * solo si su dato existe: sin fianza en ningún tamaño no se dice nada de la
 * fianza, y las condiciones de baja y fianza son las del contrato de trastero
 * (no se dicen si hay viviendas, que llevan otras).
 */
export function pricesPageFaqs(
  summary: PricesPageSummary | null,
  conditions?: PricesPageConditions | null,
): PricesFaqItem[] {
  if (!summary) return [];
  const out: PricesFaqItem[] = [];
  out.push({
    kind: 'cost',
    values: {
      minPrice: summary.minPrice,
      maxPrice: summary.maxPrice,
      samePrice: summary.minPrice === summary.maxPrice,
      cities: summary.cities.join(', '),
      ...(summary.minArea != null && summary.maxArea != null
        ? { minArea: summary.minArea, maxArea: summary.maxArea }
        : {}),
    },
  });
  if (summary.sharedTaxRate != null) {
    out.push({ kind: 'vat', values: { rate: summary.sharedTaxRate } });
  }
  if (summary.minDeposit != null && summary.maxDeposit != null) {
    out.push({
      kind: 'deposit',
      values: {
        minDeposit: summary.minDeposit,
        maxDeposit: summary.maxDeposit,
        sameDeposit: summary.minDeposit === summary.maxDeposit,
        allSizes: summary.depositSizeCount === summary.sizeCount,
      },
    });
    if (conditions && !summary.anyExempt && conditions.depositReturnDays > 0) {
      out.push({ kind: 'deposit_return', values: { days: conditions.depositReturnDays } });
    }
  }
  if (conditions && !summary.anyExempt) {
    out.push({ kind: 'move_out', values: { endOfMonth: conditions.moveOutEndOfMonth } });
  }
  if (summary.soldOutCount > 0) {
    out.push({ kind: 'sold_out', values: { count: summary.soldOutCount } });
  }
  return out;
}
