import {
  FEATURE_LABELS,
  expandIncludedFeatures,
  planLimitsLine,
  type PublicAddonCatalogDto,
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

/** Pone la línea de límites donde está la marca (y la quita si no hay ninguna). */
function withLimits(features: string[], limits: string | undefined): string[] {
  return features.flatMap((f) => (f === LIMITS_TOKEN ? (limits ? [limits] : []) : [f]));
}

export interface LandingPlan extends LandingPlanCopy {
  /** Precio mensual numérico (para los datos estructurados). */
  priceValue: number;
  /** Plan por trastero: trasteros incluidos en la cuota y precio de cada uno más. */
  perUnit?: { included: number; unitPrice: number };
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
function genericCard(live: SubscriptionPlanDto, generic: GenericPlanCopy): LandingPlan {
  const card: LandingPlan = {
    slug: live.slug,
    name: live.name,
    price: formatPrice(live.priceMonthly),
    priceValue: live.priceMonthly,
    tagline: live.description?.trim() || generic.tagline,
    cta: generic.cta,
    features: [
      planLimitsLine(live),
      ...expandIncludedFeatures(live.tenantFeatures).map((f) => FEATURE_LABELS[f]),
    ].filter((f): f is string => !!f),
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
): LandingPlan[] {
  const bySlug = new Map((catalog ?? []).map((p) => [p.slug, p]));
  const out: LandingPlan[] = [];
  for (const plan of copy) {
    const textPrice = Number.parseFloat(plan.price.replace(/[^\d.,]/g, '').replace(',', '.'));
    if (!catalog || !plan.slug) {
      out.push({
        ...plan,
        features: withLimits(plan.features, plan.limits),
        priceValue: textPrice,
      });
      continue;
    }
    const live = bySlug.get(plan.slug);
    if (!live) continue; // desactivado en el catálogo
    const merged: LandingPlan = {
      ...plan,
      name: live.name,
      // Los límites, del catálogo: lo que la web promete es lo que el plan permite.
      features: withLimits(plan.features, planLimitsLine(live)),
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
      out.push(genericCard(live, generic));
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
