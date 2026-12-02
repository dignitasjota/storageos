import { facilityPagePath } from '@storageos/shared';

import { facilityHref, type PublicWebLocale } from './i18n/messages';
import { webAddress } from './site-url';

/**
 * Dirección pública de cada local de la web del negocio: la que se enlaza y la
 * que va en `url` y `@id` de los datos estructurados. Delega en la función única
 * de direcciones (`tenantWebAddress`, shared). Puro (sin `'use client'`): lo
 * usan las páginas del servidor y las plantillas del navegador.
 *
 * El local cuya ciudad tiene página propia que lo sustituye (único de la ciudad,
 * o D1) se enlaza a `/trasteros-en-<ciudad>`; con un solo local en todo el
 * negocio, a la portada; si no, a su ficha. Así ningún enlace interno pasa por
 * la redirección de la ficha y Google ve un solo local (B8).
 */

interface LinkFacility {
  id: string;
  city: string | null;
  publicSlug: string | null;
}

export interface FacilityLinkSite {
  tenantSlug: string;
  customDomain: string | null;
  facilities: readonly LinkFacility[];
  cityPageForSingleFacility?: boolean | undefined;
}

/** Ruta del local relativa a la portada (`''` = la portada), o null sin página. */
export function facilityPath(site: FacilityLinkSite, f: LinkFacility): string | null {
  // Los datos del local pueden venir de otra respuesta (ficha, blog): se busca
  // el mismo local en la lista de la web para no confundirlo.
  const own = site.facilities.find((x) => x.id === f.id) ?? f;
  return facilityPagePath(own, site.facilities, {
    cityPageForSingleFacility: site.cityPageForSingleFacility === true,
  });
}

/** Enlace a la página pública del local (o null si no tiene). */
export function facilityPageHref(
  site: FacilityLinkSite,
  f: LinkFacility,
  locale: PublicWebLocale,
): string | null {
  const own = site.facilities.find((x) => x.id === f.id) ?? f;
  return (
    webAddress(
      site.tenantSlug,
      site.customDomain,
      {
        kind: 'facility',
        facility: own,
        facilities: site.facilities,
        cityPageForSingleFacility: site.cityPageForSingleFacility === true,
      },
      locale,
    )?.href ?? null
  );
}

/** Enlace a un local por su `publicSlug` (los `web:local/<slug>` del blog). */
export function facilityHrefBySlug(
  site: FacilityLinkSite,
  publicSlug: string,
  locale: PublicWebLocale,
): string {
  const f = site.facilities.find((x) => x.publicSlug === publicSlug);
  return (
    (f ? facilityPageHref(site, f, locale) : null) ??
    facilityHref(site.tenantSlug, publicSlug, locale, site.customDomain)
  );
}

/**
 * `@id` y `url` del local en los datos estructurados, sobre la base absoluta de
 * la web (`https://<dominio>` o `<plataforma>/s/<slug>`). Siempre los mismos en
 * portada, secciones, ficha, ciudad y zonas.
 */
export function facilityLdRef(
  base: string,
  path: string | null,
  facilityId: string,
): { '@id': string; url?: string } {
  if (path === null) return { '@id': `${base}#local-${facilityId}` };
  if (path === '') return { '@id': `${base}/#local`, url: base };
  return { '@id': `${base}/${path}#local`, url: `${base}/${path}` };
}

/**
 * Enlace «ver el centro» desde otra página: la página pública del local, o null
 * si no tiene o si es la portada (con un solo local; ahí se ofrece reservar).
 */
export function otherFacilityPageHref(
  site: FacilityLinkSite,
  f: LinkFacility,
  locale: PublicWebLocale,
): string | null {
  const path = facilityPath(site, f);
  return path ? facilityHref(site.tenantSlug, path, locale, site.customDomain) : null;
}
