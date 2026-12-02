import { subdomainIsReady, tenantSubdomainOf } from '@storageos/shared';

/** Lo que hace falta del negocio para saber dónde vive su web. */
export interface TenantWebRef {
  slug: string;
  customDomain: string | null;
  customDomainVerifiedAt: Date | null;
  subdomainReadyAt: Date | null;
  /**
   * Subdominios comodín activos (`wildcardSubdomainsActive`): todo subdominio
   * cuenta como listo aunque no se haya marcado «Hecho».
   */
  wildcardSubdomains?: boolean;
}

function originOf(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Origen (`https://host`) al que vuelve el visitante tras pagar en el TPV o
 * autorizar una domiciliación: el mismo en el que estaba, para que conserve
 * su permiso de cookies, su sesión del área de clientes y lo que guardó en el
 * navegador (todo va por origen).
 *
 * `requested` es el origen que dice el navegador. Solo se acepta si es de este
 * negocio: su dominio propio verificado, su subdominio (`<slug>.<plataforma>`)
 * o la propia plataforma (`WEB_BASE_URL`). Si no llega o no vale, el que le
 * toca: dominio propio verificado, subdominio listo (marcado «Hecho» o con el
 * comodín activo) o la plataforma.
 */
export function tenantWebOrigin(
  platformBaseUrl: string,
  tenant: TenantWebRef,
  requested?: string | null,
): string {
  const platform = originOf(platformBaseUrl);
  const platformOrigin = platform ? platform.origin : platformBaseUrl.replace(/\/+$/, '');
  const customDomain =
    tenant.customDomain && tenant.customDomainVerifiedAt ? tenant.customDomain.toLowerCase() : null;

  const asked = requested ? originOf(requested) : null;
  if (asked && (asked.protocol === 'https:' || asked.protocol === 'http:')) {
    const origin = asked.origin;
    if (origin === platformOrigin) return origin;
    if (asked.protocol === 'https:' && customDomain && asked.host === customDomain) return origin;
    // El subdominio usa el mismo protocolo que la plataforma (http en desarrollo).
    if (
      platform &&
      asked.protocol === platform.protocol &&
      tenantSubdomainOf(asked.host, platform.host) === tenant.slug
    ) {
      return origin;
    }
  }

  if (customDomain) return `https://${customDomain}`;
  if (
    platform &&
    subdomainIsReady({ readyAt: tenant.subdomainReadyAt, wildcard: tenant.wildcardSubdomains })
  ) {
    return `${platform.protocol}//${tenant.slug}.${platform.host}`;
  }
  return platformOrigin;
}
