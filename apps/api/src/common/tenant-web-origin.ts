import {
  subdomainIsReady,
  tenantSubdomainOf,
  tenantWebOriginOf,
  tenantWebUrl,
  type TenantWebLocale,
  type TenantWebPage,
  type TenantWebSite,
} from '@storageos/shared';

/** Lo que hace falta del negocio para saber dónde vive su web. */
export interface TenantWebRef {
  slug: string;
  customDomain: string | null;
  customDomainVerifiedAt: Date | null;
  /** «Hecho» en panel admin → Subdominios. Sin seleccionar, se toma como no listo. */
  subdomainReadyAt?: Date | null;
  /**
   * Subdominios comodín activos (`wildcardSubdomainsActive`): todo subdominio
   * cuenta como listo aunque no se haya marcado «Hecho». Lo pone quien carga el
   * negocio; sin él, solo cuenta el «Hecho».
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
 * ¿El subdominio `<slug>.<plataforma>` del negocio responde? Es la única regla
 * del API para las direcciones de su web: «Hecho» en el panel o comodín activo.
 */
export function isTenantSubdomainReady(tenant: TenantWebRef): boolean {
  return subdomainIsReady({
    readyAt: tenant.subdomainReadyAt,
    wildcard: tenant.wildcardSubdomains,
  });
}

/** Los datos de la web del negocio para `tenantWebAddress` (shared). */
export function tenantWebSite(platformBaseUrl: string, tenant: TenantWebRef): TenantWebSite {
  return {
    slug: tenant.slug,
    customDomain:
      tenant.customDomain && tenant.customDomainVerifiedAt
        ? tenant.customDomain.toLowerCase()
        : null,
    subdomainReady: isTenantSubdomainReady(tenant),
    platformUrl: platformBaseUrl,
  };
}

/**
 * Dirección pública absoluta de una página de la web del negocio (dominio
 * propio verificado, subdominio listo o `<plataforma>/s/<slug>`): la que va en
 * correos, mensajes de WhatsApp, el catálogo para portales y los legales. Si
 * la página no existe ahí (p. ej. `/precios` sin dominio propio), la portada.
 */
export function tenantPublicUrl(
  platformBaseUrl: string,
  tenant: TenantWebRef,
  page: TenantWebPage,
  locale: TenantWebLocale = 'es',
): string {
  return tenantWebUrl(tenantWebSite(platformBaseUrl, tenant), page, locale).url;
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
  const site = tenantWebSite(platformBaseUrl, tenant);

  const asked = requested ? originOf(requested) : null;
  if (asked && (asked.protocol === 'https:' || asked.protocol === 'http:')) {
    const origin = asked.origin;
    if (origin === platformOrigin) return origin;
    if (asked.protocol === 'https:' && site.customDomain && asked.host === site.customDomain) {
      return origin;
    }
    // El subdominio usa el mismo protocolo que la plataforma (http en desarrollo).
    if (
      platform &&
      asked.protocol === platform.protocol &&
      tenantSubdomainOf(asked.host, platform.host) === tenant.slug
    ) {
      return origin;
    }
  }

  return platform ? tenantWebOriginOf(site) : platformOrigin;
}
