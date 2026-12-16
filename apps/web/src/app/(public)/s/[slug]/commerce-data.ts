import type { TrackedPromotion } from './commerce-tracker';
import type { PublicActivePromotionDto, TenantItemFacility } from '@storageos/shared';

/** Solo lo que necesita la medición (el resto del local no viaja dos veces). */
export function trackedFacilities(
  facilities: TenantItemFacility[],
  /** Tamaños de la promoción (vacío = todos). */
  unitTypeIds: string[] = [],
): TenantItemFacility[] {
  return facilities.map((f) => ({
    id: f.id,
    publicSlug: f.publicSlug,
    name: f.name,
    unitTypes: f.unitTypes
      .filter((t) => unitTypeIds.length === 0 || unitTypeIds.includes(t.id))
      .map((t) => ({
        id: t.id,
        name: t.name,
        areaM2: t.areaM2,
        priceMonthly: t.priceMonthly,
        taxRate: t.taxRate,
      })),
  }));
}

export function trackedPromotion(
  promo: PublicActivePromotionDto | null | undefined,
): TrackedPromotion | null {
  return promo ? { id: promo.code, name: promo.name, coupon: promo.code } : null;
}
