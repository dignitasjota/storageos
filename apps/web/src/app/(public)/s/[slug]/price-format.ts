import { priceRangeForSchema } from '@storageos/shared';

import { intlLocaleFor, type PublicWebLocale } from './i18n/messages';

/**
 * Funciones PURAS de formato de precio, sin `'use client'` — las necesitan
 * tanto los constructores de JSON-LD (Server Components: `landing-shared.tsx`,
 * `[facility]/facility-shared.tsx`) como las plantillas de render (Client
 * Components). Una función exportada de un fichero `'use client'` no se puede
 * invocar directamente desde un Server Component (solo renderizar como JSX),
 * así que estas dos viven aparte.
 */
/**
 * Precio mensual con IVA de un tamaño: 21 % o el que diga la API (0 % en
 * viviendas, exentas). Sin `taxRate` (API anterior), 21 %.
 */
export function grossPrice(t: { priceMonthly: number; taxRate?: number }): number {
  return t.priceMonthly * (1 + (t.taxRate ?? 21) / 100);
}

/**
 * Tamaños con un precio de verdad: uno a 0 € está mal configurado y no se
 * anuncia (ni «desde 0 €» ni un `Offer` gratis). Con `onlyAvailable`, solo los
 * que quedan (los agotados no enseñan su precio en la ficha ni en la portada).
 */
export function pricedTypes<T extends { priceMonthly: number; available?: number }>(
  types: readonly T[],
  opts: { onlyAvailable?: boolean } = {},
): T[] {
  return types.filter((t) => t.priceMonthly > 0 && (!opts.onlyAvailable || (t.available ?? 0) > 0));
}

/**
 * Precio «desde» (con IVA) de unos tamaños: el más barato de los que quedan
 * (o de todos si no queda ninguno), y si ese precio lleva IVA (las viviendas
 * van exentas). Null sin ningún precio.
 */
export function fromPriceOf(
  types: readonly { priceMonthly: number; taxRate?: number; available: number }[],
): { amount: number; vatIncluded: boolean } | null {
  const available = pricedTypes(types, { onlyAvailable: true });
  const list = available.length > 0 ? available : pricedTypes(types);
  if (list.length === 0) return null;
  const cheapest = list.reduce((a, b) => (grossPrice(b) < grossPrice(a) ? b : a));
  return { amount: grossPrice(cheapest), vatIncluded: (cheapest.taxRate ?? 21) > 0 };
}

export function formatPrice(n: number, locale: PublicWebLocale): string {
  // Sin céntimos si es un número redondo (60 €); con céntimos si no (60,49 €):
  // antes se redondeaba siempre al euro, y la web decía 60 € con IVA incluido
  // cuando se cobraban 60,49 €.
  const whole = Math.abs(n - Math.round(n)) < 0.005;
  return n.toLocaleString(intlLocaleFor(locale), {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  });
}

/**
 * Rango de precio (IVA incl.) para la propiedad `priceRange` del JSON-LD
 * `LocalBusiness`/`SelfStorage` — ayuda a Google a mostrar el nivel de precio
 * en resultados/Maps. `null` si no hay tipos de trastero.
 */
export function priceRangeString(
  unitTypes: { priceMonthly: number; taxRate?: number; available?: number }[],
  _locale: PublicWebLocale,
  /** Solo los que quedan (los que enseñan su precio en la página). */
  opts: { onlyAvailable?: boolean } = {},
): string | null {
  const priced = pricedTypes(unitTypes, opts);
  if (priced.length === 0) return null;
  const prices = priced.map(grossPrice);
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  // schema.org pide números con punto decimal: el idioma no cambia el valor.
  return priceRangeForSchema(min, max);
}
