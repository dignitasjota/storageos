import { DEFAULT_SAAS_ADDONS, type DefaultAddon } from '../admin/default-addons';

import type { SepaTiersCatalogDto } from '../admin/sepa-mandate-tiers';

/**
 * Textos comerciales de la web de TrasterOS que dependen de datos reales:
 * qué complementos (add-ons) existen y cuántos locales admite cada plan.
 * Así la web no escribe a mano lo que ya dice el catálogo.
 */

/** Un complemento de pago aparte, tal y como se muestra en `/precios`. */
export interface CommercialExtra {
  slug: string;
  name: string;
  description: string;
  priceMonthly: number;
  /** Solo se vende a estos planes (null = a cualquiera). */
  planSlugs: string[] | null;
}

/**
 * Catálogo público de complementos (`GET /subscription-plans/addons`): los
 * activos y vendibles, con el precio que tienen hoy en el panel admin.
 * `pricesIncludeVat` dice si esos precios llevan el IVA, igual que los planes.
 */
export interface PublicAddonCatalogDto {
  pricesIncludeVat: boolean;
  addons: DefaultAddon[];
  /** Tramos de la domiciliación SEPA por clientes domiciliados (con sus notas). */
  sepaTiers?: SepaTiersCatalogDto;
}

/**
 * Complementos vendibles (sin los internos de la plataforma). Sale del catálogo
 * público del API (panel admin → Complementos) y, si el API no responde, del
 * catálogo por defecto (`DEFAULT_SAAS_ADDONS`, el mismo que siembra el seed).
 */
export function commercialExtras(
  addons: readonly DefaultAddon[] = DEFAULT_SAAS_ADDONS,
): CommercialExtra[] {
  return addons
    .filter((a) => !a.isSystem)
    .map((a) => ({
      slug: a.slug,
      name: a.name,
      description: a.description,
      priceMonthly: a.priceMonthly,
      planSlugs: a.planSlugs && a.planSlugs.length > 0 ? [...a.planSlugs] : null,
    }));
}

/** «A», «A y B», «A, B y C». */
export function joinSpanish(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`;
}

/**
 * Frase con el límite de locales de cada plan, a partir de `maxFacilities` del
 * catálogo (null = sin límite). Agrupa los planes con el mismo límite:
 * «Basic incluye 1 local, Starter llega a 3 locales y Pro y Administrador no
 * tienen límite de locales».
 */
export function localsLimitSentence(
  plans: { name: string; maxFacilities: number | null }[],
): string {
  const groups: { limit: number | null; names: string[] }[] = [];
  for (const plan of plans) {
    const group = groups.find((g) => g.limit === plan.maxFacilities);
    if (group) group.names.push(plan.name);
    else groups.push({ limit: plan.maxFacilities, names: [plan.name] });
  }
  const parts = groups.map((g) => {
    const names = joinSpanish(g.names);
    const many = g.names.length > 1;
    if (g.limit === null) return `${names} ${many ? 'no tienen' : 'no tiene'} límite de locales`;
    if (g.limit === 1) return `${names} ${many ? 'incluyen' : 'incluye'} 1 local`;
    return `${names} ${many ? 'llegan' : 'llega'} a ${g.limit} locales`;
  });
  return parts.length === 0 ? '' : `${joinSpanish(parts)}.`;
}

/**
 * Línea de límites de la tarjeta de un plan, a partir del catálogo (null = sin
 * límite): «Hasta 50 trasteros · 1 local · 1 usuario», «Hasta 1.000 trasteros ·
 * locales y usuarios sin límite».
 */
export function planLimitsLine(plan: {
  maxUnits: number | null;
  maxFacilities: number | null;
  maxUsers: number | null;
}): string {
  const n = (v: number) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const units =
    plan.maxUnits === null ? 'Trasteros sin límite' : `Hasta ${n(plan.maxUnits)} trasteros`;
  if (plan.maxFacilities === null && plan.maxUsers === null) {
    return `${units} · locales y usuarios sin límite`;
  }
  const facilities =
    plan.maxFacilities === null
      ? 'locales sin límite'
      : `${n(plan.maxFacilities)} ${plan.maxFacilities === 1 ? 'local' : 'locales'}`;
  const users =
    plan.maxUsers === null
      ? 'usuarios sin límite'
      : `${n(plan.maxUsers)} ${plan.maxUsers === 1 ? 'usuario' : 'usuarios'}`;
  return `${units} · ${facilities} · ${users}`;
}
