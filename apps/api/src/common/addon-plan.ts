/** Si el extra se puede tener en ese plan (vacío = en cualquiera). */
export function addonFitsPlan(addon: { planSlugs: string[] }, planSlug: string | null): boolean {
  return addon.planSlugs.length === 0 || (!!planSlug && addon.planSlugs.includes(planSlug));
}
