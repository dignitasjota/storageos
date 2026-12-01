/**
 * Días de margen con que se avisa de la renovación de un canal de marketing:
 * los usan el aviso diario (`MarketingRenewalsCron`) y la bandeja «Hoy».
 */
export const MARKETING_RENEWAL_SOON_DAYS = 7;

/**
 * Días que faltan para renovar (`renewsOn`, columna DATE) contando desde el día
 * de hoy del negocio (`today`, de `todayInTimezone`), o null si no toca avisar
 * (ya pasó o queda más de `MARKETING_RENEWAL_SOON_DAYS`).
 */
export function renewalDaysLeft(renewsOn: Date, today: Date): number | null {
  const days = Math.round((renewsOn.getTime() - today.getTime()) / 86_400_000);
  return days >= 0 && days <= MARKETING_RENEWAL_SOON_DAYS ? days : null;
}
