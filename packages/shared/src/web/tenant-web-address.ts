import { areaPagePath, facilityPagePath } from './area-pages';
import { citySlug } from './city-pages';

import type { TenantLegalDoc } from './legal';

/**
 * Direcciones de la web pública de un negocio (SEO web, funcionalidad 3 de la
 * revisión 2): una sola función decide dónde vive cada página, para que ningún
 * enlace interno ni dato para Google (canónica, `hreflang`, `@id`/`url` del
 * JSON-LD, `og:url`, migas, sitemap) apunte a una dirección que redirige.
 *
 * Dónde vive la web (por orden):
 * 1. Su dominio propio verificado: `https://<dominio>/…`.
 * 2. Su subdominio `<slug>.<plataforma>`, si está listo (Proxy Host y
 *    certificado, o los subdominios comodín): `trasteros.pro/s/<slug>` redirige
 *    ahí, así que la dirección pública es la del subdominio.
 * 3. Si no: `<plataforma>/s/<slug>/…`.
 *
 * Pura: no lee la base de datos ni la petición. Quien la llama le da el dato ya
 * calculado (en el API, «subdominio listo» = «Hecho» en el panel o comodín; en la
 * web, además, si la petición llegó por el subdominio).
 */

export type TenantWebLocale = 'es' | 'en';

/** Lo que hace falta saber del negocio para dar sus direcciones. */
export interface TenantWebSite {
  /** Identificador del negocio (`/s/<slug>`, `<slug>.<plataforma>`). */
  slug: string;
  /**
   * Dominio propio VERIFICADO y activo (sin protocolo), o null. Un dominio
   * pendiente o en pausa no cuenta: pásalo como null.
   */
  customDomain: string | null;
  /** El subdominio `<slug>.<plataforma>` ya responde (calculado por quien llama). */
  subdomainReady: boolean;
  /** Dirección de la plataforma (`https://trasteros.pro`, `WEB_BASE_URL`). */
  platformUrl: string;
}

/** Local de la web (lo justo para saber si su ciudad sustituye a su ficha, D1). */
export interface TenantWebFacility {
  id: string;
  city: string | null;
  publicSlug: string | null;
}

/** Página de la web del negocio. */
export type TenantWebPage =
  | { kind: 'home' }
  /**
   * Página pública de un local: la de su ciudad si la sustituye (único local de
   * la ciudad, o D1), la portada con un solo local, o su ficha. Null si no tiene.
   */
  | {
      kind: 'facility';
      facility: TenantWebFacility;
      facilities: readonly TenantWebFacility[];
      cityPageForSingleFacility?: boolean | undefined;
    }
  /** Una página de un segmento por su dirección (ficha, ciudad o zona), sin más cálculo. */
  | { kind: 'page'; slug: string }
  /** Página de la ciudad (`/trasteros-en-<ciudad>`), por el nombre de la ciudad. */
  | { kind: 'city'; city: string }
  /** `/precios` y `/contacto` (D2): solo existen con dominio propio o subdominio. */
  | { kind: 'section'; section: 'precios' | 'contacto' }
  | { kind: 'blog' }
  | { kind: 'post'; slug: string }
  /**
   * Landing de promoción (solo en español). Con `shortPath`, en el dominio propio
   * o el subdominio responde también en `/<nombre>` (y esa es su dirección).
   */
  | { kind: 'promo'; slug: string; shortPath?: boolean | undefined }
  /** Textos legales (solo en español). */
  | { kind: 'legal'; doc: TenantLegalDoc }
  /** Imagen para redes de la web (`/share_image`). */
  | { kind: 'shareImage' }
  /** Reserva online, con el local, el tamaño y el cupón que ya eligió el visitante. */
  | {
      kind: 'book';
      facilityId?: string | undefined;
      /** Slug público del local (`/reservar/<local>` en el dominio propio). */
      facilitySlug?: string | null | undefined;
      unitTypeId?: string | undefined;
      /** m² del tamaño elegido (un tipo puede tener trasteros de distintos m²). */
      areaM2?: number | undefined;
      /** Tamaño agotado: abre la lista de espera de la reserva. */
      waitlist?: boolean | undefined;
      coupon?: string | undefined;
      months?: number | undefined;
      /** Variables de seguimiento (`utm_source`…). */
      utm?: Record<string, string> | undefined;
    };

export interface TenantWebAddress {
  /** Dirección pública absoluta (canónica, `og:url`, JSON-LD, correos). */
  url: string;
  /**
   * Ruta en el navegador, sin host: `/precios` en el dominio propio o el
   * subdominio, `/s/<slug>/…` en la plataforma. Sirve para compararla con la
   * dirección actual (menú, desplazamiento a la sección).
   */
  path: string;
  /**
   * Lo que va en el `href` de un enlace interno: absoluto en el dominio propio y
   * el subdominio (sigue valiendo si la página se ve desde otro host durante un
   * cambio), relativo en la plataforma.
   */
  href: string;
}

const LOCALE_SEGMENT = 'l';

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** `https://trasteros.pro:3000/x` → `{ protocol: 'https:', host: 'trasteros.pro:3000' }`. */
function splitUrl(url: string): { protocol: string; host: string } {
  const m = /^(https?:)\/\/([^/?#]+)/i.exec(url.trim());
  if (!m) return { protocol: 'https:', host: 'trasteros.pro' };
  return { protocol: m[1]!.toLowerCase(), host: m[2]!.toLowerCase() };
}

function hostName(host: string): string {
  return host.toLowerCase().split(':')[0] ?? '';
}

/**
 * Host de la web del negocio (dominio propio o subdominio listo), o null si
 * vive en `<plataforma>/s/<slug>`.
 */
export function tenantWebHostOf(site: TenantWebSite): string | null {
  const own = site.customDomain?.trim().toLowerCase();
  if (own) return own;
  if (!site.subdomainReady) return null;
  return `${site.slug}.${splitUrl(site.platformUrl).host}`;
}

/** Protocolo con el que se llega a un host: el de la plataforma en sus subdominios, si no https. */
function protocolFor(host: string, platformUrl: string): string {
  const platform = splitUrl(platformUrl);
  const name = hostName(host);
  const root = hostName(platform.host);
  return name === root || name.endsWith(`.${root}`) ? platform.protocol : 'https:';
}

/** Origen de la web del negocio (`https://<dominio>`, `https://<slug>.<plataforma>` o la plataforma). */
export function tenantWebOriginOf(site: TenantWebSite): string {
  const host = tenantWebHostOf(site);
  if (host) return `${protocolFor(host, site.platformUrl)}//${host}`;
  const platform = splitUrl(site.platformUrl);
  return `${platform.protocol}//${platform.host}`;
}

/**
 * Base de las direcciones de la web, sin barra final: el origen con dominio
 * propio o subdominio, `<plataforma>/s/<slug>` si no. Para los `@id` del JSON-LD
 * (`${base}/#organization`).
 */
export function tenantWebBaseUrl(site: TenantWebSite): string {
  const origin = tenantWebOriginOf(site);
  return tenantWebHostOf(site) ? origin : `${origin}/s/${encodeURIComponent(site.slug)}`;
}

function query(params: [string, string][]): string {
  if (params.length === 0) return '';
  return `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`;
}

/**
 * Ruta de la página dentro de la web (relativa a su portada, sin barra
 * inicial), o null si esa página no existe aquí.
 */
function pageSuffix(page: TenantWebPage, hostBased: boolean): string | null {
  switch (page.kind) {
    case 'home':
      return '';
    case 'facility':
      return facilityPagePath(page.facility, page.facilities, {
        cityPageForSingleFacility: page.cityPageForSingleFacility === true,
      });
    case 'page':
      return page.slug ? encodeURIComponent(page.slug) : '';
    case 'city': {
      const slug = citySlug(page.city);
      return slug ? areaPagePath(slug) : null;
    }
    case 'section':
      // En `<plataforma>/s/<slug>` no hay páginas propias de precios y contacto
      // (son de la sección de la portada): quien llama enlaza el ancla.
      return hostBased ? page.section : null;
    case 'blog':
      return 'blog';
    case 'post':
      return `blog/${encodeURIComponent(page.slug)}`;
    case 'promo':
      return hostBased && page.shortPath
        ? encodeURIComponent(page.slug)
        : `promo/${encodeURIComponent(page.slug)}`;
    case 'legal':
      return page.doc;
    case 'shareImage':
      return 'share_image';
    case 'book':
      return null;
  }
}

/** Páginas que no tienen versión en inglés: siempre en español. */
function hasLocale(page: TenantWebPage): boolean {
  return !(page.kind === 'promo' || page.kind === 'legal' || page.kind === 'shareImage');
}

function bookAddress(
  site: TenantWebSite,
  page: Extract<TenantWebPage, { kind: 'book' }>,
  localeSuffix: string,
): { path: string; hash: string } {
  const params: [string, string][] = [];
  const host = tenantWebHostOf(site);
  let base: string;
  if (host) {
    // En su web, la reserva no lleva el negocio: `/reservar[/<local>]`.
    const centro = page.facilityId && page.facilitySlug ? page.facilitySlug : null;
    base = `/reservar${centro ? `/${encodeURIComponent(centro)}` : ''}${localeSuffix}`;
    if (page.facilityId && !centro) params.push(['facilityId', page.facilityId]);
  } else {
    base = `/book/${encodeURIComponent(site.slug)}${localeSuffix}`;
    if (page.facilityId) params.push(['facilityId', page.facilityId]);
  }
  if (page.facilityId && page.unitTypeId) params.push(['unitTypeId', page.unitTypeId]);
  if (page.facilityId && page.unitTypeId && page.areaM2) {
    params.push(['areaM2', String(page.areaM2)]);
  }
  if (page.facilityId && page.waitlist) {
    params.push(['waitlist', '1']);
    return { path: `${base}${query(params)}`, hash: '#waitlist' };
  }
  if (page.coupon) params.push(['coupon', page.coupon]);
  if (page.months && page.months > 1) params.push(['months', String(page.months)]);
  for (const [k, v] of Object.entries(page.utm ?? {})) params.push([k, v]);
  return { path: `${base}${query(params)}`, hash: '' };
}

/**
 * Dirección pública de una página de la web del negocio, o null si esa página
 * no existe ahí (un local sin página, `/precios` sin dominio propio ni
 * subdominio).
 *
 * La portada en un host lleva barra (`https://dominio.es/`, la forma normal de
 * esa dirección); en la plataforma no (`/s/<slug>/` redirige a `/s/<slug>`).
 */
export function tenantWebAddress(
  site: TenantWebSite,
  page: TenantWebPage,
  locale: TenantWebLocale = 'es',
): TenantWebAddress | null {
  const host = tenantWebHostOf(site);
  const origin = tenantWebOriginOf(site);
  const en = locale === 'en' && hasLocale(page);
  const localeSuffix = en ? `/${LOCALE_SEGMENT}/${locale}` : '';

  if (page.kind === 'book') {
    const { path, hash } = bookAddress(site, page, localeSuffix);
    const url = `${origin}${path}${hash}`;
    return { url, path: `${path}${hash}`, href: host ? url : `${path}${hash}` };
  }

  const suffix = pageSuffix(page, host !== null);
  if (suffix === null) return null;
  const rest = `${en ? `${LOCALE_SEGMENT}/${locale}` : ''}${en && suffix ? '/' : ''}${suffix}`;
  if (host) {
    const path = `/${rest}`;
    const url = `${origin}${path}`;
    return { url, path, href: url };
  }
  const base = `/s/${encodeURIComponent(site.slug)}`;
  const path = rest ? `${base}/${rest}` : base;
  return { url: `${trimSlash(origin)}${path}`, path, href: path };
}

/**
 * `tenantWebAddress` que nunca es null, para páginas que siempre existen
 * (portada, blog, legales, reserva…). Si se pide una que no existe, la portada.
 */
export function tenantWebUrl(
  site: TenantWebSite,
  page: TenantWebPage,
  locale: TenantWebLocale = 'es',
): TenantWebAddress {
  return (
    tenantWebAddress(site, page, locale) ??
    (tenantWebAddress(site, { kind: 'home' }, locale) as TenantWebAddress)
  );
}

/**
 * Alternativas de idioma (`hreflang`) de una página: es, en y `x-default`
 * (español). Null si la página no tiene versión en inglés o no existe.
 */
export function tenantWebLanguages(
  site: TenantWebSite,
  page: TenantWebPage,
): Record<'es' | 'en' | 'x-default', string> | null {
  if (!hasLocale(page) || page.kind === 'book') return null;
  const es = tenantWebAddress(site, page, 'es');
  const en = tenantWebAddress(site, page, 'en');
  if (!es || !en) return null;
  return { es: es.url, en: en.url, 'x-default': es.url };
}
