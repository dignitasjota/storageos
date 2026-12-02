import {
  tenantWebAddress,
  tenantWebBaseUrl,
  tenantWebUrl,
  type TenantWebAddress,
  type TenantWebLocale,
  type TenantWebPage,
  type TenantWebSite,
} from '@storageos/shared';

/**
 * URL pública del sitio (para IDs y URLs absolutas en el JSON-LD). Pura: la
 * usan las páginas del servidor y los componentes del navegador.
 */
export function siteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ??
    process.env.NEXT_PUBLIC_WEB_URL ??
    'http://localhost:3000'
  ).replace(/\/$/, '');
}

/**
 * Datos de la web de un negocio para `tenantWebAddress` (shared), con el host
 * por el que se sirve ya resuelto: el dominio propio verificado o el subdominio
 * (los datos de la página lo traen así: `withPublicHost`). Sin host, la web
 * vive en `<plataforma>/s/<slug>`.
 */
export function webSiteOf(slug: string, host: string | null | undefined): TenantWebSite {
  return { slug, customDomain: host ?? null, subdomainReady: false, platformUrl: siteUrl() };
}

/**
 * Base de las direcciones de la web (`https://<host>` o `<plataforma>/s/<slug>`),
 * para los `@id` del JSON-LD (`${base}/#organization`).
 */
export function webBaseUrl(slug: string, host: string | null | undefined): string {
  return tenantWebBaseUrl(webSiteOf(slug, host));
}

/** Dirección de una página de la web (o null si no existe ahí): `url`, `path` y `href`. */
export function webAddress(
  slug: string,
  host: string | null | undefined,
  page: TenantWebPage,
  locale: TenantWebLocale = 'es',
): TenantWebAddress | null {
  return tenantWebAddress(webSiteOf(slug, host), page, locale);
}

/** `webAddress` para páginas que siempre existen (si no, la portada). */
export function webUrl(
  slug: string,
  host: string | null | undefined,
  page: TenantWebPage,
  locale: TenantWebLocale = 'es',
): TenantWebAddress {
  return tenantWebUrl(webSiteOf(slug, host), page, locale);
}
