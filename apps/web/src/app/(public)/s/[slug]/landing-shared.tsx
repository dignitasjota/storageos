import {
  aggregateRatingLd,
  englishHomeTitle,
  faqInLanguage,
  fillLandingTexts,
  tenantWebLanguages,
  type LandingSection,
  type PublicLandingDto,
  type TenantWebPage,
  webProfileUrls,
} from '@storageos/shared';
import { notFound, redirect } from 'next/navigation';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import { trackedFacilities, trackedPromotion } from './commerce-data';
import { CommerceTracker } from './commerce-tracker';
import { facilityLdRef, facilityPath } from './facility-links';
import { isFramedTemplate } from './framed-template-names';
import { FramedTemplate } from './framed-templates';
import { HtmlLang } from './html-lang';
import {
  getPublicWebMessages,
  intlLocaleFor,
  publicWebClientMessages,
  type PublicWebLocale,
} from './i18n/messages';
import { localBusinessFields, localOffers } from './local-business-ld';
import { formatPrice, fromPriceOf, priceRangeString } from './price-format';
import { siteUrl, webBaseUrl, webSiteOf, webUrl } from './site-url';
import { LandingTemplate } from './templates';
import { TenantWebChrome } from './tenant-web-chrome';
import { WebChatWidget } from './web-chat-widget';
import { WhatsappFloatButton } from './whatsapp-float-button';

import type { Metadata } from 'next';

import { safeJsonLd } from '@/lib/json-ld';
import { withPublicHost } from '@/lib/seo/tenant-subdomain-request';
import { ApiUnavailableError, SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';
import { tenantRobots } from '@/lib/tenant-favicon';

const API_URL = SERVER_API_URL;

/** Carga la landing del tenant. `null` si no existe (404). Cacheada 5 min (ISR). */
export async function getLanding(slug: string): Promise<PublicLandingDto | null> {
  try {
    const res = await fetch(`${API_URL}/public/landing/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new ApiUnavailableError(res.status);
    // Variables de dato real ({precio_desde}…) de los textos del negocio (SEO web F6).
    // En su subdominio, las direcciones de la web van con ese host (no `/s/<slug>`).
    return await withPublicHost(slug, fillLandingTexts((await res.json()) as PublicLandingDto));
  } catch (err) {
    // Caído o sin respuesta: error (5xx), no «no existe» (404), para que los
    // buscadores no den de baja la web por una caída.
    throw err instanceof ApiUnavailableError ? err : new ApiUnavailableError(0);
  }
}

/**
 * Imagen para redes de todas las páginas de la web del negocio (SEO web F9): la
 * que subió, recortada a 1200×630, o la generada con su nombre, color y logo.
 * Siempre en su propio dominio (`<web>/share_image`): sin pasar por la
 * plataforma ni por una redirección. Va también en la tarjeta de Twitter/X.
 */
export function shareImages(
  site: Pick<PublicLandingDto, 'tenantSlug' | 'customDomain' | 'tenantName'>,
): { images: { url: string; width: number; height: number; alt: string }[] } {
  return {
    images: [
      {
        url: webUrl(site.tenantSlug, site.customDomain, { kind: 'shareImage' }).url,
        // El tamaño de `share-image.tsx`.
        width: 1200,
        height: 630,
        alt: site.tenantName,
      },
    ],
  };
}

/** `shareImages` para una página que no tiene a mano los datos de la portada. */
export async function tenantShareImages(
  slug: string,
): Promise<ReturnType<typeof shareImages> | Record<string, never>> {
  const landing = await getLanding(slug).catch(() => null);
  return landing ? shareImages(landing) : {};
}

export function landingCities(data: PublicLandingDto): string {
  const set = [...new Set(data.facilities.map((f) => f.city).filter(Boolean))] as string[];
  return set.join(', ');
}

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Desde cuánto entre los tamaños que quedan en todos los locales, y si lleva IVA. */
function landingFromPrice(
  data: PublicLandingDto,
  locale: PublicWebLocale,
): { text: string; vatIncluded: boolean } | null {
  const from = fromPriceOf(data.facilities.flatMap((f) => f.unitTypes));
  return from ? { text: formatPrice(from.amount, locale), vatIncluded: from.vatIncluded } : null;
}

/** Google corta los títulos hacia los 60 caracteres. */
const TITLE_MAX = 65;
/** Y las descripciones hacia los 160. */
const DESCRIPTION_MAX = 160;

/** El primer título que cabe; si ninguno, el último (el más corto). */
export function fitTitle(candidates: (string | null | undefined)[]): string {
  const list = candidates.filter((c): c is string => !!c);
  return list.find((c) => c.length <= TITLE_MAX) ?? list[list.length - 1] ?? '';
}

/** Recorta en una palabra, sin pasar de 160 caracteres. */
export function fitDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX) return text;
  const cut = text.slice(0, DESCRIPTION_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 80 ? cut.slice(0, space) : cut).replace(/[\s,;:.·—-]+$/, '')}…`;
}

export { siteUrl };

/** Base de los `@id` del JSON-LD de la web del negocio (la misma en todas sus páginas). */
export function ldBaseUrl(data: Pick<PublicLandingDto, 'customDomain'>, slug: string): string {
  return webBaseUrl(slug, data.customDomain);
}

/**
 * `@id` y `url` del local: los de su página pública (ficha, página de su ciudad
 * o la portada con un solo local), iguales en todas las páginas de la web.
 */
export function facilityLdId(
  base: string,
  data: Pick<PublicLandingDto, 'tenantSlug' | 'customDomain' | 'facilities'> & {
    cityPageForSingleFacility?: boolean | undefined;
  },
  f: PublicLandingDto['facilities'][number],
): { '@id': string; url?: string } {
  return facilityLdRef(base, facilityPath(data, f), f.id);
}

/** Plantillas que no pintan las opiniones o las preguntas: su JSON-LD no las lleva. */
const TEMPLATES_WITHOUT_TESTIMONIALS: readonly string[] = ['onepage'];
const TEMPLATES_WITHOUT_FAQS: readonly string[] = ['escaparate'];

/**
 * Datos estructurados de la landing: `Organization` (con las opiniones que se
 * ven en la página) + `WebSite` + un `SelfStorage` por local + `FAQPage` si hay
 * preguntas publicadas y la plantilla las pinta. Un `@graph` enlazado por
 * `@id`, no un array suelto. La nota media va porque se ve en la portada
 * (`RatingSummary`), aunque Google no dé estrellas a un negocio por las
 * valoraciones de su propia web.
 */
export function buildLandingJsonLd(
  data: PublicLandingDto,
  slug: string,
  locale: PublicWebLocale,
  /** Nombre de cada característica del local (24 h, climatizado…) en el idioma de la página. */
  featureName?: (key: string) => string,
) {
  const base = ldBaseUrl(data, slug);
  const orgId = `${base}/#organization`;

  // Solo las opiniones que se ven (con sus estrellas, si las tienen).
  const rated = TEMPLATES_WITHOUT_TESTIMONIALS.includes(data.webTemplate)
    ? []
    : data.testimonials.filter((t): t is typeof t & { rating: number } => t.rating != null);

  const organization = {
    '@type': 'Organization',
    '@id': orgId,
    name: data.tenantName,
    url: base,
    ...(data.logoUrl ? { logo: data.logoUrl } : {}),
    // Sus perfiles (Google, redes): ayudan a Google a reconocer el negocio.
    ...(webProfileUrls(data.webSeo?.profileUrls).length > 0
      ? { sameAs: webProfileUrls(data.webSeo?.profileUrls) }
      : {}),
    // La nota media se ve en la portada de todas las plantillas (`RatingSummary`).
    ...aggregateRatingLd(data.aggregateRating),
    ...(rated.length > 0
      ? {
          review: rated.map((t) => ({
            '@type': 'Review',
            author: { '@type': 'Person', name: t.author },
            reviewBody: t.comment,
            reviewRating: {
              '@type': 'Rating',
              ratingValue: t.rating,
              bestRating: 5,
              worstRating: 1,
            },
          })),
        }
      : {}),
  };

  const website = {
    '@type': 'WebSite',
    '@id': `${base}/#website`,
    url: base,
    name: data.tenantName,
    publisher: { '@id': orgId },
    inLanguage: intlLocaleFor(locale),
  };

  // Mismo nodo que la ficha del local (mismo `@id`, misma dirección, horario y
  // oferta), para que Google no vea dos locales distintos.
  const selfStorages = data.facilities.map((f) => {
    const priceRange = priceRangeString(f.unitTypes, locale, { onlyAvailable: true });
    const offers = localOffers(f, locale);
    return {
      '@type': 'SelfStorage',
      ...facilityLdId(base, data, f),
      name: `${data.tenantName} — ${f.name}`,
      parentOrganization: { '@id': orgId },
      ...(f.imageUrls.length > 0 ? { image: f.imageUrls } : {}),
      ...localBusinessFields(f),
      ...(priceRange ? { priceRange } : {}),
      currenciesAccepted: 'EUR',
      // Las mismas características que dice la ficha del local (mismo `@id`).
      ...(featureName && f.features.length > 0
        ? {
            amenityFeature: f.features.map((key) => ({
              '@type': 'LocationFeatureSpecification',
              name: featureName(key),
              value: true,
            })),
          }
        : {}),
      ...(offers.length > 0 ? { makesOffer: offers } : {}),
    };
  });

  const faqPage =
    data.faqs.length > 0 && !TEMPLATES_WITHOUT_FAQS.includes(data.webTemplate)
      ? {
          '@type': 'FAQPage',
          mainEntity: data.faqs.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: { '@type': 'Answer', text: f.answer },
          })),
        }
      : null;

  return {
    '@context': 'https://schema.org',
    '@graph': [organization, website, ...selfStorages, ...(faqPage ? [faqPage] : [])],
  };
}

/** `hreflang` es/en + x-default de una página de la web (`tenantWebAddress`). */
function languageAlternates(
  data: Pick<PublicLandingDto, 'customDomain'>,
  slug: string,
  page: TenantWebPage = { kind: 'home' },
): Record<string, string> {
  return tenantWebLanguages(webSiteOf(slug, data.customDomain), page) ?? {};
}

export async function buildLandingMetadata(
  slug: string,
  locale: PublicWebLocale,
  section?: LandingSection,
  /** Petición por el subdominio del negocio (lo mira la página, que puede leer cabeceras). */
  subdomain = false,
): Promise<Metadata> {
  const data = await getLanding(slug);
  if (!data) {
    // Sin la plantilla «· TrasterOS» del layout raíz: no es una página de TrasterOS.
    return {
      title: { absolute: locale === 'en' ? 'Not found' : 'No encontrado' },
      robots: { index: false },
    };
  }
  const where = landingCities(data);
  // Los textos SEO propios se escriben en español: en inglés se usan los generados.
  const seo = locale === 'es' ? (data.webSeo ?? {}) : {};
  const en = locale === 'en';
  const from = landingFromPrice(data, locale);
  const fromPrice = from?.text ?? null;
  // El claim de la portada solo si ya dice dónde: si no, «Trasteros en <localidad>»,
  // que es lo que se busca (y el precio si cabe).
  const headlineHasCity =
    !!data.webHeadline &&
    data.facilities.some((f) => !!f.city && fold(data.webHeadline!).includes(fold(f.city)));
  const localTitle = (() => {
    const word = en ? 'Storage units' : 'Trasteros';
    const head = `${word}${where ? ` ${en ? 'in' : 'en'} ${where}` : ''}`;
    const withPrice = fromPrice
      ? `${head} ${en ? 'from' : 'desde'} ${fromPrice}/${en ? 'month' : 'mes'} · ${data.tenantName}`
      : null;
    // Con muchas ciudades no caben todas: sin la lista.
    return fitTitle([withPrice, `${head} · ${data.tenantName}`, `${word} · ${data.tenantName}`]);
  })();
  // El titular de la portada puede tener hasta 160 caracteres: solo si cabe.
  const headlineTitle =
    data.webHeadline && (headlineHasCity || !where)
      ? `${data.webHeadline} · ${data.tenantName}`
      : null;
  const generatedTitle =
    headlineTitle && headlineTitle.length <= TITLE_MAX ? headlineTitle : localTitle;
  // En inglés, uno generado con datos reales (el titular de la portada y los
  // textos SEO propios los escribe el negocio en español: D6).
  const title = en
    ? englishHomeTitle({
        tenantName: data.tenantName,
        cities: [...new Set(data.facilities.map((f) => f.city).filter(Boolean))] as string[],
        fromPrice,
      })
    : (seo.homeTitle ?? generatedTitle);
  // «(IVA incl.)» solo si el precio lo lleva (las viviendas van exentas).
  const vat = from?.vatIncluded ? (en ? ' (VAT incl.)' : ' (IVA incl.)') : '';
  const pricePart = fromPrice
    ? en
      ? ` from ${fromPrice}/month${vat}`
      : ` desde ${fromPrice}/mes${vat}`
    : '';
  const describe = (price: string) =>
    en
      ? `Storage units${where ? ` in ${where}` : ''}${price}. Rent yours with ${data.tenantName}: check sizes and availability and book online in minutes.`
      : `Trasteros${where ? ` en ${where}` : ''}${price}. Alquila el tuyo con ${data.tenantName}: consulta tamaños y disponibilidad y reserva online en minutos.`;
  // Sin el precio si se pasa de los 160 caracteres que enseña Google.
  const generatedDescription = fitDescription(
    describe(pricePart).length <= DESCRIPTION_MAX ? describe(pricePart) : describe(''),
  );
  const description = seo.homeDescription ?? generatedDescription;
  if (section) {
    return sectionMetadata(
      data,
      slug,
      where,
      section,
      locale,
      await tenantRobots(slug, true, subdomain),
    );
  }
  // La dirección pública de la web (dominio propio, subdominio listo o
  // `/s/<slug>`): la ruta de la plataforma no compite por SEO.
  const canonical = webUrl(slug, data.customDomain, { kind: 'home' }, locale).url;
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    alternates: { canonical, languages: languageAlternates(data, slug) },
    robots: await tenantRobots(slug, true, subdomain),
    // Solo en el homepage de la propiedad (esta ruta) — es lo que exige el
    // método "Etiqueta HTML" de Google Search Console.
    ...(data.googleSiteVerification
      ? { verification: { google: data.googleSiteVerification } }
      : {}),
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      url: canonical,
      ...shareImages(data),
    },
    twitter: { card: 'summary_large_image', title, description, ...shareImages(data) },
  };
}

/**
 * Título y descripción propios de `/precios` y `/contacto` (SEO web D2): páginas
 * con contenido propio y canónica a sí mismas. Los textos SEO que escribió el
 * negocio mandan; si no, los generados con sus datos.
 */
function sectionMetadata(
  data: PublicLandingDto,
  slug: string,
  where: string,
  section: LandingSection,
  locale: PublicWebLocale,
  /** La misma decisión de indexación que la portada (D3/D4). */
  robots: { index: boolean; follow: boolean },
): Metadata {
  const prices = priceRangeString(
    data.facilities.flatMap((f) => f.unitTypes),
    locale,
  );
  // Los textos SEO propios se escriben en español: en inglés se usan los generados.
  const seo = locale === 'es' ? (data.webSeo ?? {}) : {};
  const customTitle = section === 'precios' ? seo.pricesTitle : seo.contactTitle;
  const customDescription = section === 'precios' ? seo.pricesDescription : seo.contactDescription;
  let title: string;
  let generatedDescription: string;
  if (locale === 'en') {
    const inWhere = where ? ` in ${where}` : '';
    title =
      section === 'precios'
        ? fitTitle([
            `Storage unit prices${inWhere} · ${data.tenantName}`,
            `Storage unit prices · ${data.tenantName}`,
          ])
        : `Contact · ${data.tenantName}`;
    generatedDescription =
      section === 'precios'
        ? `Sizes and prices of ${data.tenantName}'s storage units${inWhere}${
            prices ? ` (${prices})` : ''
          }, VAT included. Book online in minutes.`
        : `Contact ${data.tenantName}${inWhere}: phone, address and opening hours${
            data.contactEnabled ? ', and a contact form' : ''
          }.`;
  } else {
    const en = where ? ` en ${where}` : '';
    title =
      customTitle ??
      (section === 'precios'
        ? fitTitle([
            `Precios de trasteros${en} · ${data.tenantName}`,
            `Precios de trasteros · ${data.tenantName}`,
          ])
        : `Contacto · ${data.tenantName}`);
    generatedDescription =
      section === 'precios'
        ? `Tamaños y precios de los trasteros de ${data.tenantName}${en}${
            prices ? ` (${prices})` : ''
          }, con IVA incluido. Reserva online en minutos.`
        : `Contacta con ${data.tenantName}${en}: teléfono, dirección y horario${
            data.contactEnabled ? ', y formulario para escribirnos' : ''
          }.`;
  }
  const description = customDescription ?? fitDescription(generatedDescription);
  const page: TenantWebPage = { kind: 'section', section };
  // Solo se piden en la web del negocio en un host (el middleware no las sirve
  // en `/s/<slug>`); si no, la portada.
  const url = webUrl(slug, data.customDomain, page, locale).url;
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    alternates: { canonical: url, languages: languageAlternates(data, slug, page) },
    robots,
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      url,
      ...shareImages(data),
    },
    twitter: { card: 'summary_large_image', title, description, ...shareImages(data) },
  };
}

/**
 * Cuerpo de la página de landing del tenant, parametrizado por `locale` —
 * lo comparten la ruta por defecto (`/s/[slug]`, español) y la ruta con
 * segmento de idioma (`/s/[slug]/l/[locale]`).
 */
export async function LandingPageBody({ slug, locale }: { slug: string; locale: PublicWebLocale }) {
  const full = await getLanding(slug);
  if (!full) notFound();
  // El texto de las páginas de zona no viaja al navegador (solo sus enlaces).
  // Las preguntas frecuentes, en el idioma de la página (la versión inglesa si
  // el negocio la escribió; si no, la española).
  const data = {
    ...full,
    areaPages: [],
    faqs: full.faqs.map((f) => faqInLanguage(f, locale)),
    // El titular lo escribe el negocio en español: en `/l/en` el H1 es el
    // generado en inglés de cada plantilla (como el título, D6).
    webHeadline: locale === 'en' ? null : full.webHeadline,
  };

  // Web «externa»: quien llegue por `/s/<slug>` en el dominio de la
  // plataforma (enlace viejo, o el dominio propio se desverificó tras
  // configurarla) va a la web real del tenant en vez de nuestras plantillas.
  // El backend ya fuerza `webTemplate` a `default` si no hay dominio propio
  // verificado (ver `landing.service.ts`), así que `customDomain` debería
  // venir siempre — si no, cae al `else` de abajo (plantilla por defecto).
  if (data.webTemplate === 'external' && data.customDomain) {
    redirect(`https://${data.customDomain}`);
  }

  // Datos estructurados: Organization+AggregateRating/Review reales, WebSite,
  // un SelfStorage por local y FAQPage si hay preguntas publicadas.
  const messages = await getPublicWebMessages(locale);
  const tFeatures = createTranslator({
    locale: intlLocaleFor(locale),
    messages,
    namespace: 'publicWeb.features',
  }) as unknown as (key: string) => string;
  const jsonLd = buildLandingJsonLd(data, slug, locale, (key) => tFeatures(key));

  return (
    <NextIntlClientProvider
      locale={intlLocaleFor(locale)}
      messages={publicWebClientMessages(messages, data.webTemplate)}
    >
      <HtmlLang locale={locale} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />
      {isFramedTemplate(data.webTemplate) ? (
        // Plantillas con marco propio (Una página, Escaparate, Cabe, Trstrom,
        // Una página móvil y Corporativa): traen su menú y su pie. Solo llega
        // al navegador el código de la del negocio (`FramedTemplate`).
        <FramedTemplate template={data.webTemplate} data={data} locale={locale} />
      ) : (
        <TenantWebChrome
          data={data}
          locale={locale}
          hasBlog={data.hasBlog}
          googleAnalyticsId={data.googleAnalyticsId}
        >
          <LandingTemplate data={data} locale={locale} />
        </TenantWebChrome>
      )}
      <CommerceTracker
        list="home"
        facilities={trackedFacilities(data.facilities)}
        promotion={trackedPromotion(data.activePromotion)}
      />
      <WhatsappFloatButton number={data.whatsappNumber} />
      <WebChatWidget
        slug={data.tenantSlug}
        enabled={data.webChatEnabled}
        tenantName={data.tenantName}
        brandColor={data.brandColor}
        customDomain={data.customDomain}
        aboveWhatsapp={!!data.whatsappNumber}
      />
    </NextIntlClientProvider>
  );
}
