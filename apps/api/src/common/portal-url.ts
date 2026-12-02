import { tenantPublicUrl, type TenantWebRef } from './tenant-web-origin';

/**
 * Login del área de clientes de un tenant: bajo su dominio propio verificado
 * (ya resuelve el tenant) o bajo la plataforma con `?slug=`.
 */
export function tenantPortalLoginUrl(
  webBaseUrl: string,
  tenant: { slug: string; customDomain: string | null; customDomainVerifiedAt: Date | null },
): string {
  if (tenant.customDomain && tenant.customDomainVerifiedAt) {
    return `https://${tenant.customDomain}/portal/login`;
  }
  return `${webBaseUrl}/portal/login?slug=${encodeURIComponent(tenant.slug)}`;
}

/**
 * Reserva online del tenant con el local y el tamaño ya elegidos: `/reservar`
 * en su dominio propio verificado o su subdominio listo, `/book/<slug>` en la
 * plataforma (`tenantWebAddress`, la misma regla que la web).
 */
export function tenantBookingUrl(
  webBaseUrl: string,
  tenant: TenantWebRef,
  params: { facilityId?: string | null; unitTypeId?: string | null } = {},
): string {
  return tenantPublicUrl(webBaseUrl, tenant, {
    kind: 'book',
    ...(params.facilityId ? { facilityId: params.facilityId } : {}),
    ...(params.unitTypeId ? { unitTypeId: params.unitTypeId } : {}),
  });
}
