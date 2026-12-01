import { DEFAULT_SAAS_ADDONS, type DefaultAddon } from '../admin/default-addons';
import { FEATURE_LABELS, resolvePlanFeatures, type TenantFeature } from '../features';

import { joinSpanish } from './commercial';

/**
 * En qué plan está cada función, para las páginas de funcionalidades y
 * soluciones de la web de TrasterOS (SEO web M8). Sale del catálogo de planes
 * (las funciones de cada plan público) y del de complementos: la web nunca
 * escribe a mano qué plan incluye qué.
 */

/** Un plan público tal y como lo devuelve el catálogo (`GET /subscription-plans`). */
export interface AvailabilityPlan {
  slug: string;
  name: string;
  /** Funciones del plan guardadas en el catálogo (vacío = las del mapa en código). */
  tenantFeatures?: unknown;
}

export interface FeatureAvailability {
  feature: TenantFeature;
  /** Nombre de la función: el del complemento si se vende suelta. */
  label: string;
  /** Planes que la incluyen, en el orden del catálogo (de más barato a más caro). */
  includedIn: string[];
  /** Complemento de pago aparte para los planes que no la incluyen, o null. */
  extra: { name: string; priceMonthly: number; plans: string[] } | null;
}

/**
 * Disponibilidad de una función: qué planes la incluyen y, en los demás, si se
 * puede contratar como complemento (y en cuáles, si el complemento solo se
 * vende a algunos planes). Null si no está en ningún plan ni se vende suelta.
 */
export function featureAvailability(
  feature: TenantFeature,
  plans: readonly AvailabilityPlan[],
  addons: readonly DefaultAddon[] = DEFAULT_SAAS_ADDONS,
): FeatureAvailability | null {
  const includedIn = plans.filter((p) => resolvePlanFeatures(p).includes(feature));
  const addon = addons.find((a) => a.feature === feature && !a.isSystem) ?? null;
  const rest = plans.filter(
    (p) =>
      !includedIn.includes(p) &&
      (!addon?.planSlugs || addon.planSlugs.length === 0 || addon.planSlugs.includes(p.slug)),
  );
  const extra =
    addon && rest.length > 0
      ? { name: addon.name, priceMonthly: addon.priceMonthly, plans: rest.map((p) => p.name) }
      : null;
  if (includedIn.length === 0 && !extra) return null;
  return {
    feature,
    label: addon?.name ?? FEATURE_LABELS[feature],
    includedIn: includedIn.map((p) => p.name),
    extra,
  };
}

const eur = (n: number) => `${Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ',')} €`;

/**
 * La frase de una función: «Incluido en Pro y Administrador; en Basic y
 * Starter, complemento de 9 € al mes», «Complemento de 18 € al mes en
 * cualquier plan» o «Incluido en todos los planes».
 */
export function featureAvailabilitySentence(
  a: FeatureAvailability,
  plans: readonly AvailabilityPlan[],
): string {
  const all = a.includedIn.length === plans.length;
  if (all) return 'Incluido en todos los planes.';
  const extra = a.extra ? `complemento de ${eur(a.extra.priceMonthly)} al mes` : null;
  if (a.includedIn.length === 0) {
    const everywhere = a.extra && a.extra.plans.length === plans.length;
    return everywhere
      ? `Complemento de ${eur(a.extra!.priceMonthly)} al mes, en cualquier plan.`
      : `Complemento de ${eur(a.extra!.priceMonthly)} al mes, en ${joinSpanish(a.extra!.plans)}.`;
  }
  const included = `Incluido en ${joinSpanish(a.includedIn)}`;
  return extra ? `${included}; en ${joinSpanish(a.extra!.plans)}, ${extra}.` : `${included}.`;
}
