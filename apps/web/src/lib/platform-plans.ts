import {
  DEFAULT_SEPA_MANDATE_BANDS,
  FEATURE_LABELS,
  isRetiredFeature,
  expandIncludedFeatures,
  planLimitsLine,
  sepaPlanFeatureLine,
  sepaTierGroupFor,
  sepaTiersCatalog,
  type PublicAddonCatalogDto,
  type SepaTierGroup,
  type SepaTiersCatalogDto,
  type SubscriptionPlanDto,
} from '@storageos/shared';

import { SERVER_API_URL, internalApiHeaders, serverApiTimeout } from '@/lib/server-api';

/** Tarjeta de un plan en la portada (textos en `landing.pricing.plans`). */
export interface LandingPlanCopy {
  /** Slug del plan del catálogo con el que se cruzan precio y anualidad. */
  slug?: string;
  name: string;
  price: string;
  yearly?: number;
  tagline: string;
  cta: string;
  highlight?: boolean;
  /**
   * Límites del plan sin catálogo (API caída). Con catálogo, la línea sale de
   * `maxUnits`, `maxFacilities` y `maxUsers` del plan (panel admin → Planes).
   */
  limits?: string;
  /** `{limites}` marca dónde va la línea de límites. */
  features: string[];
}

/** Marca de la línea de límites en `features`. */
export const LIMITS_TOKEN = '{limites}';
/** Marca de la línea de la domiciliación SEPA (con su asterisco) en `features`. */
export const SEPA_TOKEN = '{sepa}';

/** Planes que llevan la domiciliación SEPA incluida si no hay catálogo (API caída). */
const SEPA_INCLUDED_FALLBACK = new Set(['pro', 'administrador']);

/** Los tramos de la domiciliación SEPA (los de serie si el API no responde). */
export function sepaTiersOrDefault(addons: PublicAddonCatalogDto | null): SepaTiersCatalogDto {
  return (
    addons?.sepaTiers ??
    sepaTiersCatalog(
      DEFAULT_SEPA_MANDATE_BANDS,
      addons?.addons.find((a) => a.slug === 'addon-sepa')?.priceMonthly ?? 9,
    )
  );
}

/** ¿El plan incluye SEPA o la tiene como extra? */
export function sepaGroupOfPlan(
  plan: Pick<SubscriptionPlanDto, 'slug' | 'tenantFeatures'> | { slug?: string },
): SepaTierGroup {
  if ('tenantFeatures' in plan && plan.tenantFeatures) {
    return sepaTierGroupFor(expandIncludedFeatures(plan.tenantFeatures));
  }
  return SEPA_INCLUDED_FALLBACK.has(plan.slug ?? '') ? 'included' : 'addon';
}

/** La línea de la tarjeta (con asterisco) y su nota al pie. */
export function sepaCopyFor(
  group: SepaTierGroup,
  tiers: SepaTiersCatalogDto,
): { line: string; note: string } {
  return {
    line: sepaPlanFeatureLine(group, tiers.bands),
    note: group === 'addon' ? tiers.noteAddon : tiers.noteIncluded,
  };
}

/** Pone la línea de la domiciliación SEPA donde está la marca. */
function withSepa(features: string[], line: string): string[] {
  return features.map((f) => (f === SEPA_TOKEN ? line : f));
}

/** Pone la línea de límites donde está la marca (y la quita si no hay ninguna). */
function withLimits(features: string[], limits: string | undefined): string[] {
  return features.flatMap((f) => (f === LIMITS_TOKEN ? (limits ? [limits] : []) : [f]));
}

export interface LandingPlan extends LandingPlanCopy {
  /** Precio mensual numérico (para los datos estructurados). */
  priceValue: number;
  /** Plan por trastero: trasteros incluidos en la cuota y precio de cada uno más. */
  perUnit?: { included: number; unitPrice: number };
  /** Nota al pie (el asterisco de la domiciliación SEPA por tramos). */
  footnote?: string;
}

/**
 * Planes activos del catálogo (panel admin → Planes). `null` si la API no
 * responde: la portada usa entonces los precios de los textos.
 */
export async function fetchPublicPlans(): Promise<SubscriptionPlanDto[] | null> {
  try {
    const res = await fetch(`${SERVER_API_URL}/v1/subscription-plans`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    return (await res.json()) as SubscriptionPlanDto[];
  } catch {
    return null;
  }
}

/**
 * Complementos que se anuncian (panel admin → Complementos), con su precio de
 * hoy y si llevan IVA. Si el API no responde, el catálogo de serie
 * (`DEFAULT_SAAS_ADDONS`) y el IVA según el catálogo de planes, si lo hay.
 */
export async function fetchPublicAddons(): Promise<PublicAddonCatalogDto | null> {
  try {
    const res = await fetch(`${SERVER_API_URL}/v1/subscription-plans/addons`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    return (await res.json()) as PublicAddonCatalogDto;
  } catch {
    return null;
  }
}

function formatPrice(n: number): string {
  return Number.isInteger(n)
    ? `${n}€`
    : `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}€`;
}

/** Textos de la tarjeta de un plan del catálogo que no tiene los suyos en `landing.pricing.plans`. */
export interface GenericPlanCopy {
  tagline: string;
  cta: string;
}

/** Tarjeta de un plan creado en el panel (sin textos propios): todo sale del catálogo. */
function genericCard(
  live: SubscriptionPlanDto,
  generic: GenericPlanCopy,
  tiers: SepaTiersCatalogDto,
): LandingPlan {
  const sepa = sepaCopyFor(sepaGroupOfPlan(live), tiers);
  const card: LandingPlan = {
    slug: live.slug,
    name: live.name,
    price: formatPrice(live.priceMonthly),
    priceValue: live.priceMonthly,
    tagline: live.description?.trim() || generic.tagline,
    cta: generic.cta,
    features: [
      planLimitsLine(live),
      // La domiciliación con su asterisco (incluida o como extra).
      ...expandIncludedFeatures(live.tenantFeatures)
        .filter((f) => f !== 'sepa' && !isRetiredFeature(f))
        .map((f) => FEATURE_LABELS[f]),
      sepa.line,
    ].filter((f): f is string => !!f),
    footnote: sepa.note,
  };
  if (live.priceYearly > 0) card.yearly = live.priceYearly;
  if (live.includedUnits != null && live.extraUnitPrice != null) {
    card.perUnit = { included: live.includedUnits, unitPrice: live.extraUnitPrice };
  }
  return card;
}

/**
 * Cruza las tarjetas de la portada con el catálogo: el nombre, el precio, la
 * anualidad y los límites salen del plan con ese slug y un plan desactivado
 * deja de mostrarse. Un plan público creado en el panel (sin textos propios)
 * sale con una tarjeta hecha con sus datos. Sin catálogo (API caída) se usan
 * los precios de los textos.
 */
export function mergeLandingPlans(
  copy: LandingPlanCopy[],
  catalog: SubscriptionPlanDto[] | null,
  generic?: GenericPlanCopy,
  /** Tramos de la domiciliación SEPA (los de serie si no se pasan). */
  sepaTiers: SepaTiersCatalogDto = sepaTiersOrDefault(null),
): LandingPlan[] {
  const bySlug = new Map((catalog ?? []).map((p) => [p.slug, p]));
  const out: LandingPlan[] = [];
  for (const plan of copy) {
    const textPrice = Number.parseFloat(plan.price.replace(/[^\d.,]/g, '').replace(',', '.'));
    if (!catalog || !plan.slug) {
      const sepa = sepaCopyFor(sepaGroupOfPlan({ slug: plan.slug }), sepaTiers);
      const hasSepa = plan.features.includes(SEPA_TOKEN);
      out.push({
        ...plan,
        features: withSepa(withLimits(plan.features, plan.limits), sepa.line),
        priceValue: textPrice,
        ...(hasSepa ? { footnote: sepa.note } : {}),
      });
      continue;
    }
    const live = bySlug.get(plan.slug);
    if (!live) continue; // desactivado en el catálogo
    const sepa = sepaCopyFor(sepaGroupOfPlan(live), sepaTiers);
    const merged: LandingPlan = {
      ...plan,
      name: live.name,
      // Los límites, del catálogo: lo que la web promete es lo que el plan permite.
      features: withSepa(withLimits(plan.features, planLimitsLine(live)), sepa.line),
      ...(plan.features.includes(SEPA_TOKEN) ? { footnote: sepa.note } : {}),
      price: formatPrice(live.priceMonthly),
      priceValue: live.priceMonthly,
    };
    if (live.priceYearly > 0) merged.yearly = live.priceYearly;
    else delete merged.yearly;
    if (live.includedUnits != null && live.extraUnitPrice != null) {
      merged.perUnit = { included: live.includedUnits, unitPrice: live.extraUnitPrice };
    }
    out.push(merged);
  }
  if (catalog && generic) {
    const withCopy = new Set(copy.map((c) => c.slug).filter(Boolean));
    for (const live of catalog) {
      // Un plan gratis no se anuncia (ya no se ofrece ninguno).
      if (withCopy.has(live.slug) || live.priceMonthly <= 0) continue;
      out.push(genericCard(live, generic, sepaTiers));
    }
    // Del más barato al más caro, también con los planes nuevos.
    out.sort((a, b) => a.priceValue - b.priceValue);
  }
  return out;
}

/** Si los precios de la plataforma ya incluyen el IVA (por defecto, sí). */
export function catalogIncludesVat(catalog: SubscriptionPlanDto[] | null): boolean | null {
  const first = catalog?.[0];
  return first?.pricesIncludeVat ?? null;
}
