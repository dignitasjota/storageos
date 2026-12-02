import { parseWebLink } from '@storageos/shared';

import { facilityHrefBySlug, type FacilityLinkSite } from './facility-links';
import {
  blogHref,
  blogPostHref,
  bookHref,
  facilityHref,
  landingHref,
  type PublicWebLocale,
} from './i18n/messages';
import { webUrl } from './site-url';

/** Sección de trasteros y precios de la portada de cada plantilla. */
export const PRICES_ANCHOR: Record<string, string> = {
  onepage: 'espacios',
  escaparate: 'centros',
  corporate: 'centros',
  onepagemovil: 'trasteros',
  trstrom: 'trasteros',
  cabe: 'trasteros',
};

export interface SiteLinkContext {
  tenantSlug: string;
  locale: PublicWebLocale;
  customDomain: string | null;
  webTemplate: string;
  /**
   * Los locales de la web: con ellos, `web:local/<slug>` va a la página pública
   * del local (la de su ciudad o la portada si la sustituyen). Sin ellos, a su ficha.
   */
  site?: FacilityLinkSite;
}

/**
 * Dirección real de un enlace `web:…` del blog en esta web (trasteros.pro o
 * el dominio propio). Lo que no es `web:` se devuelve tal cual; un `web:` mal
 * escrito, a la portada.
 */
export function resolveSiteHref(href: string, ctx: SiteLinkContext): string {
  if (!href.startsWith('web:')) return href;
  const { tenantSlug: slug, locale, customDomain } = ctx;
  const home = landingHref(slug, locale, customDomain);
  const link = parseWebLink(href);
  if (!link) return home;
  if (link.kind === 'section') {
    switch (link.section) {
      // Con dominio propio, `/precios` y `/contacto` son páginas propias (D2).
      case 'precios':
        return customDomain
          ? sectionPageHref(customDomain, 'precios', locale)
          : `${home}#${PRICES_ANCHOR[ctx.webTemplate] ?? 'precios'}`;
      case 'reservar':
        return bookHref(slug, locale, undefined, customDomain);
      case 'contacto':
        return customDomain
          ? sectionPageHref(customDomain, 'contacto', locale)
          : `${home}#contacto`;
      case 'calculadora':
        return `${home}#calculadora`;
      case 'blog':
        return blogHref(slug, locale, customDomain);
    }
  }
  switch (link.kind) {
    case 'local':
      return ctx.site
        ? facilityHrefBySlug(ctx.site, link.slug, locale)
        : facilityHref(slug, link.slug, locale, customDomain);
    case 'pagina':
      return facilityHref(slug, link.slug, locale, customDomain);
    case 'post':
      return blogPostHref(slug, link.slug, locale, customDomain);
    case 'promo':
      return webUrl(slug, customDomain, { kind: 'promo', slug: link.slug }).href;
  }
  return home;
}

/**
 * `/precios` o `/contacto` de la web en un host (dominio propio o subdominio:
 * páginas propias, SEO web D2). En `/s/<slug>` no existen: allí se enlaza la
 * sección de la portada.
 */
export function sectionPageHref(
  customDomain: string,
  section: 'precios' | 'contacto',
  locale: PublicWebLocale,
): string {
  // El host ya va resuelto: el identificador no se usa en la dirección.
  return webUrl('', customDomain, { kind: 'section', section }, locale).href;
}
