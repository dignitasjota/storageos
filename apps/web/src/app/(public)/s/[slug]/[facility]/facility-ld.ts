import {
  aggregateRatingLd,
  areaPagePath,
  type AreaPageFaq,
  type PublicFacilityLandingDto,
} from '@storageos/shared';

import { facilityLdRef } from '../facility-links';
import { intlLocaleFor, type PublicWebLocale } from '../i18n/messages';
import { faqPageLd, localBusinessFields, localOffers } from '../local-business-ld';
import { priceRangeString } from '../price-format';
import { webBaseUrl, webUrl } from '../site-url';

/**
 * Datos estructurados de la ficha de local: `Organization`+`WebSite`, el
 * `SelfStorage` (con imágenes, descripción, características y los tamaños con
 * su precio), `BreadcrumbList` (los mismos niveles que el de la página) y
 * `FAQPage` con las preguntas que se ven.
 *
 * Módulo puro (sin `'use client'` ni nada de servidor): lo usa la página, que
 * se pinta en el navegador.
 *
 * `pagePath` es la dirección pública del local relativa a la portada: la de la
 * página de su ciudad si la sustituye, `''` con un solo local (la portada) o la
 * de su ficha. Da el mismo `@id` y la misma `url` que la portada y las demás
 * páginas (un solo local para Google).
 */
export function buildFacilityJsonLd(
  data: PublicFacilityLandingDto,
  slug: string,
  pagePath: string,
  locale: PublicWebLocale,
  opts: {
    faqs?: AreaPageFaq[];
    pageName?: string;
    /** El texto de presentación que se ve en la página. */
    description?: string;
    /** Nombre de cada característica (24 h, climatizado…) en el idioma de la página. */
    featureNames?: string[];
  } = {},
) {
  const tenantBase = webBaseUrl(slug, data.customDomain);
  const orgId = `${tenantBase}/#organization`;
  const ref = facilityLdRef(tenantBase, pagePath, data.facility.id);
  const pageUrl = ref.url ?? tenantBase;
  const f = data.facility;

  const organization = {
    '@type': 'Organization',
    '@id': orgId,
    name: data.tenantName,
    url: tenantBase,
    ...(data.logoUrl ? { logo: data.logoUrl } : {}),
    // La nota media del negocio se ve en la ficha (`RatingSummary`): va donde se ve.
    ...aggregateRatingLd(data.aggregateRating),
  };

  const website = {
    '@type': 'WebSite',
    '@id': `${tenantBase}/#website`,
    url: tenantBase,
    name: data.tenantName,
    publisher: { '@id': orgId },
    inLanguage: intlLocaleFor(locale),
  };

  // Solo los tamaños que enseñan su precio en la página (los que quedan).
  const priceRange = priceRangeString(f.unitTypes, locale, { onlyAvailable: true });
  const en = locale === 'en';
  // Cada tamaño con su precio al mes, como se ve en la página.
  const offers = localOffers(f, locale);
  // La nota media no va: no se ve en la página y Google no da estrellas a un
  // negocio por las opiniones de su propia web.
  const selfStorage = {
    '@type': 'SelfStorage',
    ...ref,
    name: `${data.tenantName} — ${f.name}`,
    ...(opts.description ? { description: opts.description } : {}),
    parentOrganization: { '@id': orgId },
    ...(f.imageUrls.length > 0 ? { image: f.imageUrls } : {}),
    ...localBusinessFields(f, { areaServed: data.areaPage?.content?.nearbyAreas ?? [] }),
    ...(priceRange ? { priceRange } : {}),
    currenciesAccepted: 'EUR',
    ...(opts.featureNames && opts.featureNames.length > 0
      ? {
          amenityFeature: opts.featureNames.map((name) => ({
            '@type': 'LocationFeatureSpecification',
            name,
            value: true,
          })),
        }
      : {}),
    ...(offers.length > 0 ? { makesOffer: offers } : {}),
  };

  // Los mismos niveles que se ven: negocio › ciudad (si hay página) › local.
  // Con un solo local la página del local es la portada: sin migas.
  const cityUrl =
    data.cityPage && !opts.pageName
      ? webUrl(
          data.tenantSlug,
          data.customDomain,
          { kind: 'page', slug: areaPagePath(data.cityPage.slug) },
          locale,
        ).url
      : null;
  const crumbs = [
    { name: data.tenantName, item: tenantBase },
    ...(cityUrl && data.cityPage
      ? [
          {
            name: en
              ? `Storage units in ${data.cityPage.name}`
              : `Trasteros en ${data.cityPage.name}`,
            item: cityUrl,
          },
        ]
      : []),
    { name: opts.pageName ?? f.name, item: pageUrl },
  ];
  const breadcrumb =
    pageUrl === tenantBase
      ? null
      : {
          '@type': 'BreadcrumbList',
          itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, ...c })),
        };

  // Las mismas preguntas que se ven en la página.
  const faq = faqPageLd(opts.faqs ?? data.areaPage?.content?.faqs ?? [], `${pageUrl}#faq`);
  return {
    '@context': 'https://schema.org',
    '@graph': [
      organization,
      website,
      selfStorage,
      ...(breadcrumb ? [breadcrumb] : []),
      ...(faq ? [faq] : []),
    ],
  };
}

/**
 * Dirección pública de la ficha que se está viendo: la de la página de su
 * ciudad (cuando la ficha se pinta dentro de ella), la portada con un solo
 * local o la propia ficha.
 */
export function facilityPagePathOf(
  data: Pick<PublicFacilityLandingDto, 'singleFacility' | 'areaPage'>,
  facilitySlug: string,
  asCityPagePath?: string,
): string {
  if (asCityPagePath) return asCityPagePath;
  return data.singleFacility ? '' : facilitySlug;
}
