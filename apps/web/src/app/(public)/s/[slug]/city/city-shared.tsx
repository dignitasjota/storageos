import {
  WEEKDAYS,
  areaPagePath,
  areaServedNames,
  cityFromPageSlug,
  dayHoursText,
  fillAreaContent,
  resolveAreaPages,
  seoVariablesFor,
  tenantLanguageLinks,
  tenantPageTranslated,
  type AreaPageFaq,
  type PublicLandingDto,
  type ResolvedAreaPage,
} from '@storageos/shared';
import { notFound, permanentRedirect } from 'next/navigation';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import { FacilityBody } from '../[facility]/facility-body';
import { facilityDescription, nameRedundant, type PublicWebT } from '../[facility]/facility-seo';
import { getFacility } from '../[facility]/facility-shared';
import { trackedFacilities } from '../commerce-data';
import { CommerceTracker } from '../commerce-tracker';
import {
  cityPageHref,
  getPublicWebMessages,
  intlLocaleFor,
  landingHref,
  publicWebClientMessages,
  type PublicWebLocale,
} from '../i18n/messages';
import { facilityLdId, fitDescription, fitTitle, getLanding, shareImages } from '../landing-shared';
import { faqPageLd, localBusinessFields } from '../local-business-ld';
import { formatPrice, grossPrice, pricedTypes } from '../price-format';
import { themeFor } from '../promo/promo-theme';
import { webBaseUrl, webUrl } from '../site-url';
import { siteChromeTemplate, TenantSiteChrome } from '../tenant-site-chrome';
import { WebChatWidget } from '../web-chat-widget';
import { WhatsappFloatButton } from '../whatsapp-float-button';

import { CityBody } from './city-body';

import type { Metadata } from 'next';

import { safeJsonLd } from '@/lib/json-ld';
import { isTenantSubdomainRequest } from '@/lib/seo/tenant-subdomain-request';
import { tenantRobots } from '@/lib/tenant-favicon';

type Facility = PublicLandingDto['facilities'][number];
type AreaPage = ResolvedAreaPage<Facility>;

/** Página de zona (`trasteros-en-<zona>`): ciudad con locales o zona cercana, o null. */
export async function getCityPage(
  slug: string,
  pageSlug: string,
): Promise<{ data: PublicLandingDto; page: AreaPage; pages: AreaPage[] } | null> {
  const city = cityFromPageSlug(pageSlug);
  if (!city) return null;
  const data = await getLanding(slug);
  if (!data || data.webTemplate === 'external') return null;
  const pages = resolveAreaPages(data.facilities, data.areaPages ?? [], {
    cityPageForSingleFacility: data.cityPageForSingleFacility === true,
  });
  const found = pages.find((p) => p.slug === city);
  if (!found) return null;
  // Variables de dato real del texto propio (F6): los datos de esta página.
  const page = found.content
    ? { ...found, content: fillAreaContent(found.content, pageVariables(found)) }
    : found;
  return { data, page, pages };
}

/**
 * Datos de las variables de una página de zona: el precio más bajo de sus
 * locales, la zona y, con un solo local (el de la ciudad o el más cercano), su
 * nombre y su horario. Con varios locales, `{local}` y `{horario}` no tienen
 * un dato único y se quitan.
 */
function pageVariables(page: AreaPage) {
  return seoVariablesFor(page.facilities, { city: page.name });
}

/** A dónde lleva la dirección cuando no tiene página propia (un solo local: la portada). */
function redirectUrl(data: PublicLandingDto, page: AreaPage, locale: PublicWebLocale) {
  return page.redirect ? landingHref(data.tenantSlug, locale, data.customDomain) : null;
}

/** Precio más bajo (con su IVA) de lo que queda en los locales de la página. */
function minPrice(page: AreaPage): { amount: number; vatIncluded: boolean } | null {
  const types = pricedTypes(
    page.facilities.flatMap((f) => f.unitTypes),
    { onlyAvailable: true },
  );
  if (types.length === 0) return null;
  const cheapest = types.reduce((a, b) => (grossPrice(b) < grossPrice(a) ? b : a));
  return { amount: grossPrice(cheapest), vatIncluded: (cheapest.taxRate ?? 21) > 0 };
}

/** Preguntas visibles: las propias y, después, las generadas que aplican. */
async function pageFaqs(
  data: PublicLandingDto,
  page: AreaPage,
  locale: PublicWebLocale,
): Promise<AreaPageFaq[]> {
  const messages = await getPublicWebMessages(locale);
  const t = createTranslator({
    locale: intlLocaleFor(locale),
    messages,
    namespace: 'publicWeb.city',
  });
  const min = minPrice(page);
  const price = min != null ? formatPrice(min.amount, locale) : null;
  const own = page.content?.faqs ?? [];
  const generated: AreaPageFaq[] = [];
  if (page.kind === 'city') {
    generated.push({
      question: t('q1', { city: page.name }),
      answer: price
        ? t('a1', { city: page.name, tenantName: data.tenantName, price })
        : t('a1NoPrice'),
    });
    generated.push({
      question: t('q2', { city: page.name, tenantName: data.tenantName }),
      answer: t('a2', {
        city: page.name,
        count: page.facilities.length,
        // Sin el nombre si solo repite la localidad («Mislata: Mislata, …»).
        addresses: page.facilities
          .map((f) =>
            [nameRedundant(f, data.tenantName) ? null : f.name, f.address]
              .filter(Boolean)
              .join(', '),
          )
          .join('; '),
      }),
    });
  }
  // Con un solo local con horario, la pregunta de horario con sus datos reales.
  // Un local por abrir aún no tiene horario.
  const only =
    page.kind === 'city' && page.facilities.length === 1 && !page.facilities[0]?.preOpening
      ? page.facilities[0]
      : null;
  const hours = only?.openingHours ?? null;
  if (only && hours && WEEKDAYS.some((d) => hours[d] !== undefined)) {
    const th = createTranslator({
      locale: intlLocaleFor(locale),
      messages,
      namespace: 'publicWeb.hours',
    });
    const labels = { closed: th('closed'), allDay: th('allDay'), and: th('and') };
    const dayNames = createTranslator({
      locale: intlLocaleFor(locale),
      messages,
      namespace: 'publicWeb.hours',
    });
    const lines = WEEKDAYS.map(
      (d) => `${dayNames(d)}: ${dayHoursText(hours[d] ?? null, labels)}`,
    ).join('; ');
    generated.push({
      question: t('qHours', { name: only.name }),
      answer: t('aHours', { name: only.name, lines }),
    });
  }
  // Zona cercana: se dice que no hay centro allí y cuál es el más cercano (D11).
  if (page.kind === 'nearby') {
    generated.push({
      question: t('qNearby', { city: page.name }),
      answer: t('aNearby', {
        city: page.name,
        names: page.facilities.map((f) => f.name).join(', '),
      }),
    });
  }
  generated.push({ question: t('q3'), answer: t('a3') });
  const seen = new Set(own.map((f) => f.question.trim().toLowerCase()));
  return [...own, ...generated.filter((f) => !seen.has(f.question.trim().toLowerCase()))];
}

export async function buildCityMetadata(
  slug: string,
  pageSlug: string,
  locale: PublicWebLocale,
): Promise<Metadata | null> {
  const found = await getCityPage(slug, pageSlug);
  if (!found) return null;
  const { data, page } = found;
  // Lleva a otra página (la portada o la ficha del local): no se indexa.
  if (page.redirect) return { robots: { index: false, follow: true } };
  const min = minPrice(page);
  const price = min != null ? formatPrice(min.amount, locale) : null;
  // «(IVA incl.)» solo si el precio lo lleva (las viviendas van exentas).
  const vat = min?.vatIncluded ? (locale === 'en' ? ' (VAT incl.)' : ' (IVA incl.)') : '';
  const near = page.kind === 'nearby';
  const names = page.facilities.map((f) => f.name).join(', ');
  // Los textos propios están en español: en inglés se usan los generados.
  const own = locale === 'es' ? page.content : null;
  const head =
    locale === 'en'
      ? `Storage units ${near ? 'near' : 'in'} ${page.name}`
      : `Trasteros ${near ? 'cerca de' : 'en'} ${page.name}`;
  const withPrice = price
    ? `${head} ${locale === 'en' ? 'from' : 'desde'} ${price}/${locale === 'en' ? 'month' : 'mes'} · ${data.tenantName}`
    : null;
  // Con el precio si cabe (Google corta hacia los 60 caracteres).
  const sole = page.kind === 'city' && page.facilities.length === 1 ? page.facilities[0] : null;
  // Sin texto propio de la página, el de la ficha del local (es la misma página, D1).
  const soleOwn = locale === 'es' ? sole : null;
  const title =
    own?.seoTitle || soleOwn?.seoTitle || fitTitle([withPrice, `${head} · ${data.tenantName}`]);
  const t = createTranslator({
    locale: intlLocaleFor(locale),
    messages: await getPublicWebMessages(locale),
    namespace: 'publicWeb',
  }) as unknown as PublicWebT;
  const description =
    own?.seoDescription ||
    soleOwn?.seoDescription ||
    // Un solo local en la ciudad: su dirección, tamaños y precio.
    (sole
      ? facilityDescription(t, sole, data.tenantName, locale)
      : near
        ? locale === 'en'
          ? `Storage units near ${page.name}: ${names} (${data.tenantName})${price ? `, from ${price}/month${vat}` : ''}. Check sizes and book online.`
          : `Trasteros cerca de ${page.name}: ${names} (${data.tenantName})${price ? `, desde ${price}/mes${vat}` : ''}. Consulta tamaños y reserva online.`
        : locale === 'en'
          ? `${page.facilities.length} storage locations of ${data.tenantName} in ${page.name}${price ? `, from ${price}/month${vat}` : ''}. Check sizes and availability and book online.`
          : `${page.facilities.length === 1 ? 'Un centro' : `${page.facilities.length} centros`} de ${data.tenantName} en ${page.name}${price ? `, desde ${price}/mes${vat}` : ''}. Consulta tamaños y disponibilidad y reserva online.`);
  // Con texto propio del negocio (en español) no hay versión inglesa: la de
  // `/l/en/...` lleva canónica a la española y ninguna lleva `hreflang` (D6).
  const alternates = tenantLanguageLinks(
    {
      es: webUrl(slug, data.customDomain, { kind: 'page', slug: areaPagePath(page.slug) }, 'es')
        .url,
      en: webUrl(slug, data.customDomain, { kind: 'page', slug: areaPagePath(page.slug) }, 'en')
        .url,
    },
    locale,
    tenantPageTranslated('area', page.content),
  );
  const finalDescription = fitDescription(description);
  // La dirección de la página para `og:url` (la canónica, que puede ser la española).
  const canonical = alternates.canonical;
  return {
    title: { absolute: title },
    description: finalDescription,
    alternates,
    // Una zona cercana sin texto propio suficiente no se indexa.
    robots: await tenantRobots(slug, page.indexable, await isTenantSubdomainRequest()),
    openGraph: {
      title,
      description: finalDescription,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      ...(canonical ? { url: canonical } : {}),
      ...shareImages(data),
    },
    // Sin esto heredan la tarjeta de TrasterOS del layout raíz.
    twitter: {
      card: 'summary_large_image',
      title,
      description: finalDescription,
      ...shareImages(data),
    },
  };
}

export async function CityPageBody({
  slug,
  pageSlug,
  locale,
}: {
  slug: string;
  pageSlug: string;
  locale: PublicWebLocale;
}) {
  const found = await getCityPage(slug, pageSlug);
  if (!found) notFound();
  const { data, page, pages } = found;
  const target = redirectUrl(data, page, locale);
  if (target) permanentRedirect(target);

  const messages = await getPublicWebMessages(locale);
  const clientMessages = publicWebClientMessages(messages, await siteChromeTemplate(slug));
  const faqs = await pageFaqs(data, page, locale);

  // Único local de la ciudad: la página muestra su ficha completa.
  const sole = page.soleFacility?.publicSlug
    ? await getFacility(slug, page.soleFacility.publicSlug)
    : null;
  if (sole) {
    const facilityData = {
      ...sole,
      brandColor: themeFor(sole.webTemplate, sole.brandColor).accent,
    };
    return (
      <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
        <TenantSiteChrome
          slug={slug}
          fallback={facilityData}
          locale={locale}
          hideReserve={false}
          googleAnalyticsId={sole.googleAnalyticsId}
          languageHrefBuilder={(l) => cityPageHref(slug, page.slug, l, data.customDomain)}
        >
          <FacilityBody
            data={facilityData}
            slug={slug}
            facilitySlug={sole.facility.publicSlug ?? areaPagePath(page.slug)}
            locale={locale}
            asCityPage={{
              path: areaPagePath(page.slug),
              faqs,
              h1: locale === 'es' ? (page.content?.h1 ?? null) : null,
            }}
          />
        </TenantSiteChrome>
        <CommerceTracker list="city" facilities={trackedFacilities([sole.facility])} />
        <WhatsappFloatButton number={sole.whatsappNumber} facilityName={sole.facility.name} />
        <WebChatWidget
          slug={sole.tenantSlug}
          enabled={sole.webChatEnabled}
          tenantName={sole.tenantName}
          brandColor={sole.brandColor}
          customDomain={sole.customDomain}
          aboveWhatsapp={!!sole.whatsappNumber}
        />
      </NextIntlClientProvider>
    );
  }

  // El texto de las demás páginas no viaja al navegador.
  const site = { ...data, areaPages: [] };
  const min = minPrice(page);
  const base = webBaseUrl(slug, data.customDomain);
  const pageUrl = `${base}/${areaPagePath(page.slug)}`;
  // Una zona cercana no redefine a qué zonas da servicio el local: es el mismo
  // negocio (`@id`) que en su página, y declararía otra lista distinta.
  const served =
    page.kind === 'nearby' ? [] : areaServedNames(page, page.content?.nearbyAreas ?? []);
  const faqLd = faqPageLd(faqs, `${pageUrl}#faq`);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'ItemList',
        name: `${data.tenantName} — ${page.name}`,
        itemListElement: page.facilities.map((f, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          item: {
            '@type': 'SelfStorage',
            // El mismo `@id` y la misma dirección que en la portada y su ficha.
            ...facilityLdId(base, data, f),
            name: `${data.tenantName} — ${f.name}`,
            ...localBusinessFields(f, { areaServed: served }),
          },
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: data.tenantName, item: base },
          { '@type': 'ListItem', position: 2, name: page.name, item: pageUrl },
        ],
      },
      ...(faqLd ? [faqLd] : []),
    ],
  };
  return (
    <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />
      <TenantSiteChrome
        slug={slug}
        fallback={site}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
        languageHrefBuilder={(l) => cityPageHref(slug, page.slug, l, data.customDomain)}
      >
        <CityBody
          data={site}
          page={page}
          faqs={faqs}
          others={pages
            .filter((p) => p.slug !== page.slug && p.indexable)
            .map((p) => ({ name: p.name, slug: p.slug, kind: p.kind }))}
          fromPrice={min != null ? formatPrice(min.amount, locale) : null}
          locale={locale}
        />
      </TenantSiteChrome>
      <CommerceTracker
        list="city"
        facilities={trackedFacilities(
          data.facilities.filter((f) => page.facilities.some((x) => x.id === f.id)),
        )}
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
