import {
  englishHomeTitle,
  faqInLanguage,
  type LandingSection,
  type PublicLandingDto,
  fillLandingTexts,
  tenantPageUrl,
} from '@storageos/shared';
import { notFound, redirect } from 'next/navigation';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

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
import { formatPrice, grossPrice, priceRangeString } from './price-format';
import { LandingTemplate } from './templates';
import { TenantWebChrome } from './tenant-web-chrome';
import { WebChatWidget } from './web-chat-widget';
import { WhatsappFloatButton } from './whatsapp-float-button';

import type { Metadata } from 'next';

import { safeJsonLd } from '@/lib/json-ld';
import { tenantSubdomainOrigin } from '@/lib/seo/tenant-subdomain';
import { withSubdomainHost } from '@/lib/seo/tenant-subdomain-request';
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
    return await withSubdomainHost(slug, fillLandingTexts((await res.json()) as PublicLandingDto));
  } catch (err) {
    // Caído o sin respuesta: error (5xx), no «no existe» (404), para que los
    // buscadores no den de baja la web por una caída.
    throw err instanceof ApiUnavailableError ? err : new ApiUnavailableError(0);
  }
}

/**
 * Imagen para redes que subió el negocio (SEO web F9), para las páginas de su
 * web que no tienen una propia. La portada la sirve `opengraph-image.tsx`; las
 * demás páginas declaran su propio `openGraph` y no la heredan, así que la
 * ponen con esto. Sin imagen subida no se pone nada (como hasta ahora).
 */
export function shareImages(url: string | null | undefined): { images?: { url: string }[] } {
  return url ? { images: [{ url }] } : {};
}

/** `shareImages` para una página que no tiene a mano los datos de la portada. */
export async function tenantShareImages(slug: string): Promise<{ images?: { url: string }[] }> {
  const landing = await getLanding(slug).catch(() => null);
  return shareImages(landing?.ogImageUrl);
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

/** Desde cuánto (IVA incluido) entre los tamaños que quedan en todos los locales. */
function landingFromPrice(data: PublicLandingDto, locale: PublicWebLocale): string | null {
  const types = data.facilities.flatMap((f) => f.unitTypes);
  const pool = types.filter((t) => t.available > 0);
  const list = pool.length > 0 ? pool : types;
  return list.length > 0 ? formatPrice(Math.min(...list.map(grossPrice)), locale) : null;
}

/** URL pública del sitio (para IDs/URLs absolutas en el JSON-LD). */
export function siteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ??
    process.env.NEXT_PUBLIC_WEB_URL ??
    'http://localhost:3000'
  ).replace(/\/$/, '');
}

/** Base de los `@id` del JSON-LD de la web del negocio (la misma en todas sus páginas). */
export function ldBaseUrl(data: Pick<PublicLandingDto, 'customDomain'>, slug: string): string {
  return data.customDomain ? `https://${data.customDomain}` : `${siteUrl()}/s/${slug}`;
}

/** `@id` del local: el de su ficha (`<ficha>#local`), o uno propio si no tiene ficha. */
export function facilityLdId(base: string, f: PublicLandingDto['facilities'][number]): string {
  return f.publicSlug ? `${base}/${f.publicSlug}#local` : `${base}#local-${f.id}`;
}

/**
 * Datos estructurados de la landing: `Organization` (con `aggregateRating`/
 * `review` reales de los testimonios NPS) + `WebSite` + un `SelfStorage` por
 * local + `FAQPage` si hay preguntas publicadas. Un `@graph` enlazado por
 * `@id`, no un array suelto.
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

  // Nota del negocio: todas sus valoraciones con estrellas (null si hay menos de 5).
  const rated = data.testimonials.filter(
    (t): t is typeof t & { rating: number } => t.rating != null,
  );

  const organization = {
    '@type': 'Organization',
    '@id': orgId,
    name: data.tenantName,
    url: base,
    ...(data.logoUrl ? { logo: data.logoUrl } : {}),
    ...(data.aggregateRating
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: data.aggregateRating.ratingValue,
            reviewCount: data.aggregateRating.ratingCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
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
    const priceRange = priceRangeString(f.unitTypes, locale);
    const pageUrl = f.publicSlug ? `${base}/${f.publicSlug}` : null;
    const offers = localOffers(f, locale);
    return {
      '@type': 'SelfStorage',
      '@id': facilityLdId(base, f),
      name: `${data.tenantName} — ${f.name}`,
      parentOrganization: { '@id': orgId },
      ...(f.imageUrls.length > 0 ? { image: f.imageUrls } : {}),
      ...(pageUrl ? { url: pageUrl } : {}),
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
    data.faqs.length > 0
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

/** `hreflang` alternates es/en + x-default, absolutos si hay dominio propio. */
function languageAlternates(
  data: Pick<PublicLandingDto, 'customDomain'>,
  slug: string,
): Record<string, string> {
  const base = data.customDomain ? `https://${data.customDomain}` : `/s/${slug}`;
  // Sin barra final: `/s/<slug>/` redirige a `/s/<slug>` y una alternativa que
  // redirige no vale para indexar (`tenantPageUrl`).
  return {
    es: tenantPageUrl(base),
    en: tenantPageUrl(base, 'l/en'),
    'x-default': tenantPageUrl(base),
  };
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
    return {
      title: locale === 'en' ? 'Not found' : 'No encontrado',
      robots: { index: false },
    };
  }
  const where = landingCities(data);
  // Los textos SEO propios se escriben en español: en inglés se usan los generados.
  const seo = locale === 'es' ? (data.webSeo ?? {}) : {};
  const en = locale === 'en';
  const fromPrice = landingFromPrice(data, locale);
  // El claim de la portada solo si ya dice dónde: si no, «Trasteros en <localidad>»,
  // que es lo que se busca (y el precio si cabe).
  const headlineHasCity =
    !!data.webHeadline &&
    data.facilities.some((f) => !!f.city && fold(data.webHeadline!).includes(fold(f.city)));
  const localTitle = (() => {
    const head = `${en ? 'Storage units' : 'Trasteros'}${where ? ` ${en ? 'in' : 'en'} ${where}` : ''}`;
    const withPrice = fromPrice
      ? `${head} ${en ? 'from' : 'desde'} ${fromPrice}/${en ? 'month' : 'mes'} · ${data.tenantName}`
      : null;
    return withPrice && withPrice.length <= 65 ? withPrice : `${head} · ${data.tenantName}`;
  })();
  const generatedTitle =
    data.webHeadline && (headlineHasCity || !where)
      ? `${data.webHeadline} · ${data.tenantName}`
      : localTitle;
  // En inglés, uno generado con datos reales (el titular de la portada y los
  // textos SEO propios los escribe el negocio en español: D6).
  const title = en
    ? englishHomeTitle({
        tenantName: data.tenantName,
        cities: [...new Set(data.facilities.map((f) => f.city).filter(Boolean))] as string[],
        fromPrice,
      })
    : (seo.homeTitle ?? generatedTitle);
  const pricePart = fromPrice
    ? en
      ? ` from ${fromPrice}/month (VAT incl.)`
      : ` desde ${fromPrice}/mes (IVA incl.)`
    : '';
  const describe = (price: string) =>
    en
      ? `Storage units${where ? ` in ${where}` : ''}${price}. Rent yours with ${data.tenantName}: check sizes and availability and book online in minutes.`
      : `Trasteros${where ? ` en ${where}` : ''}${price}. Alquila el tuyo con ${data.tenantName}: consulta tamaños y disponibilidad y reserva online en minutos.`;
  // Sin el precio si se pasa de los 160 caracteres que enseña Google.
  const generatedDescription =
    describe(pricePart).length <= 160 ? describe(pricePart) : describe('');
  const description = seo.homeDescription ?? generatedDescription;
  const base = data.customDomain
    ? `https://${data.customDomain}`
    : subdomain
      ? tenantSubdomainOrigin(slug)
      : `/s/${slug}`;
  if (section) {
    return sectionMetadata(
      data,
      base,
      where,
      section,
      locale,
      await tenantRobots(slug, true, subdomain),
    );
  }
  // Con dominio propio activo, el canonical apunta a él (versión canónica);
  // así la ruta `/s/<slug>` de la plataforma no compite por SEO.
  const canonical = locale === 'en' ? tenantPageUrl(base, 'l/en') : tenantPageUrl(base);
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
    // La imagen se inyecta sola desde `opengraph-image.tsx` de este segmento
    // (convención de Next) — dinámica por tenant (logo/color/nombre propios).
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      // En español la sirve `opengraph-image.tsx` (este segmento); `/l/en` es otro.
      ...(locale === 'en' ? shareImages(data.ogImageUrl) : {}),
    },
    twitter: { card: 'summary_large_image', title, description },
  };
}

/**
 * Título y descripción propios de `/precios` y `/contacto` (SEO web D2): páginas
 * con contenido propio y canónica a sí mismas. Los textos SEO que escribió el
 * negocio mandan; si no, los generados con sus datos.
 */
function sectionMetadata(
  data: PublicLandingDto,
  base: string,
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
        ? `Storage unit prices${inWhere} · ${data.tenantName}`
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
        ? `Precios de trasteros${en} · ${data.tenantName}`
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
  const description = customDescription ?? generatedDescription;
  const path = locale === 'en' ? `/l/en/${section}` : `/${section}`;
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    alternates: {
      canonical: `${base}${path}`,
      languages: {
        es: `${base}/${section}`,
        en: `${base}/l/en/${section}`,
        'x-default': `${base}/${section}`,
      },
    },
    robots,
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      url: `${base}${path}`,
      ...shareImages(data.ogImageUrl),
    },
    twitter: { card: 'summary_large_image', title, description },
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
