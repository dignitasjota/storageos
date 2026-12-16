import { faqInLanguage, type PublicLandingDto } from '@storageos/shared';
import { notFound, redirect } from 'next/navigation';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import { trackedFacilities, trackedPromotion } from './commerce-data';
import { CommerceTracker } from './commerce-tracker';
import { HtmlLang } from './html-lang';
import {
  getPublicWebMessages,
  intlLocaleFor,
  publicWebClientMessages,
  type PublicWebLocale,
} from './i18n/messages';
import { facilityLdId, getLanding, ldBaseUrl } from './landing-shared';
import { faqPageLd, localBusinessFields, localOffers } from './local-business-ld';
import { themeFor } from './promo/promo-theme';
import { ContactPageContent, PricesPageContent } from './section-pages-body';
import { contactPageTexts, pricesPageTexts, type SectionT } from './section-pages-text';
import { webUrl } from './site-url';
import { TenantSiteChrome } from './tenant-site-chrome';
import { WebChatWidget } from './web-chat-widget';
import { WhatsappFloatButton } from './whatsapp-float-button';

import type { AreaPageFaq } from '@storageos/shared';
import type { ReactNode } from 'react';

import { safeJsonLd } from '@/lib/json-ld';

/**
 * `/precios` y `/contacto` de la web de un negocio (SEO web D2): páginas con
 * contenido propio (ya no la portada bajando a una sección), con la cabecera y
 * el pie de su plantilla. Solo existen en su dominio propio y en su subdominio
 * de la plataforma: lo decide la página (la cabecera del middleware).
 */

type Section = 'precios' | 'contacto';

/** Dirección absoluta de la sección (la de la canónica). */

/**
 * Datos estructurados de `/precios` y `/contacto`. Cada local es el MISMO nodo
 * que en la portada y en su ficha (mismo `@id`): aquí se le añade lo de la
 * página (catálogo de precios o forma de contacto), nunca un local nuevo.
 */
export function buildSectionJsonLd(
  data: PublicLandingDto,
  slug: string,
  locale: PublicWebLocale,
  section: Section,
  opts: { name: string; description: string; faqs: AreaPageFaq[]; crumb: string },
) {
  const base = ldBaseUrl(data, slug);
  const orgId = `${base}/#organization`;
  const pageUrl = webUrl(slug, data.customDomain, { kind: 'section', section }, locale).url;
  const en = locale === 'en';
  const facilities = data.facilities.filter(
    (f) => section === 'contacto' || f.unitTypes.length > 0,
  );

  const locals = facilities.map((f) => {
    const ref = facilityLdId(base, data, f);
    const id = ref['@id'];
    if (section === 'precios') {
      // `/precios` enseña también el precio de los agotados.
      const offers = localOffers(f, locale, { includeSoldOut: true });
      return {
        '@type': 'SelfStorage',
        '@id': id,
        ...(ref.url ? { url: ref.url } : {}),
        name: `${data.tenantName} — ${f.name}`,
        parentOrganization: { '@id': orgId },
        // La dirección: sin ella, la prueba de resultados enriquecidos da el
        // nodo como no válido (el resto de datos del local están en su página).
        ...(localBusinessFields(f).address ? { address: localBusinessFields(f).address } : {}),
        hasOfferCatalog: {
          '@type': 'OfferCatalog',
          name: `${en ? 'Storage units' : 'Trasteros'} ${f.name}${f.city ? ` (${f.city})` : ''}`,
          itemListElement: offers,
        },
      };
    }
    const contact =
      f.contactPhone || f.contactEmail
        ? {
            contactPoint: {
              '@type': 'ContactPoint',
              contactType: 'customer service',
              ...(f.contactPhone ? { telephone: f.contactPhone } : {}),
              ...(f.contactEmail ? { email: f.contactEmail } : {}),
            },
          }
        : {};
    return {
      '@type': 'SelfStorage',
      '@id': id,
      ...(ref.url ? { url: ref.url } : {}),
      name: `${data.tenantName} — ${f.name}`,
      parentOrganization: { '@id': orgId },
      ...(f.imageUrls.length > 0 ? { image: f.imageUrls } : {}),
      ...localBusinessFields(f),
      ...contact,
    };
  });

  const page = {
    '@type': section === 'contacto' ? 'ContactPage' : 'WebPage',
    '@id': `${pageUrl}#webpage`,
    url: pageUrl,
    name: opts.name,
    description: opts.description,
    inLanguage: intlLocaleFor(locale),
    isPartOf: { '@id': `${base}/#website` },
    about: locals.map((l) => ({ '@id': l['@id'] })),
  };
  const breadcrumb = {
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: data.tenantName, item: base },
      { '@type': 'ListItem', position: 2, name: opts.crumb, item: pageUrl },
    ],
  };
  const faq = faqPageLd(opts.faqs, `${pageUrl}#faq`);
  return {
    '@context': 'https://schema.org',
    '@graph': [page, breadcrumb, ...locals, ...(faq ? [faq] : [])],
  };
}

async function loadSection(slug: string, locale: PublicWebLocale) {
  const full = await getLanding(slug);
  if (!full) notFound();
  // Web «externa»: las secciones son de nuestras plantillas, no de su web.
  if (full.webTemplate === 'external' && full.customDomain) {
    redirect(`https://${full.customDomain}`);
  }
  const data: PublicLandingDto = {
    ...full,
    areaPages: [],
    faqs: full.faqs.map((f) => faqInLanguage(f, locale)),
  };
  const messages = await getPublicWebMessages(locale);
  const translator = (namespace: string) =>
    createTranslator({
      locale: intlLocaleFor(locale),
      messages,
      namespace: namespace as never,
    }) as unknown as SectionT;
  const brand = themeFor(data.webTemplate, data.brandColor).accent;
  return { data, messages, translator, brand };
}

/** Marco común: idioma, datos estructurados, cabecera y pie de la plantilla, WhatsApp y chat. */
function SectionFrame({
  slug,
  locale,
  section,
  data,
  messages,
  jsonLd,
  children,
}: {
  slug: string;
  locale: PublicWebLocale;
  section: Section;
  data: PublicLandingDto;
  messages: Awaited<ReturnType<typeof getPublicWebMessages>>;
  jsonLd: object;
  children: ReactNode;
}) {
  return (
    <NextIntlClientProvider
      locale={intlLocaleFor(locale)}
      messages={publicWebClientMessages(messages, data.webTemplate, 'section')}
    >
      <HtmlLang locale={locale} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />
      <TenantSiteChrome
        slug={slug}
        fallback={data}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
        // Mismo host: la misma sección en el otro idioma.
        languageHrefBuilder={(l) => (l === 'en' ? `/l/en/${section}` : `/${section}`)}
      >
        {children}
      </TenantSiteChrome>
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

/** Página `/precios`: tamaños, precio real con su IVA, disponibilidad, fianza y preguntas. */
export async function PricesPageBody({ slug, locale }: { slug: string; locale: PublicWebLocale }) {
  const { data, messages, translator, brand } = await loadSection(slug, locale);
  const t = translator('publicWeb.pricesPage');
  const texts = pricesPageTexts(t, data, locale);
  const jsonLd = buildSectionJsonLd(data, slug, locale, 'precios', {
    name: texts.heading,
    description: texts.intro,
    faqs: texts.faqs,
    crumb: t('breadcrumb'),
  });
  return (
    <SectionFrame
      slug={slug}
      locale={locale}
      section="precios"
      data={data}
      messages={messages}
      jsonLd={jsonLd}
    >
      <CommerceTracker
        list="prices"
        facilities={trackedFacilities(data.facilities)}
        promotion={trackedPromotion(data.activePromotion)}
      />
      <PricesPageContent
        data={data}
        locale={locale}
        brand={brand}
        heading={texts.heading}
        intro={texts.intro}
        groups={texts.groups}
        faqs={texts.faqs}
      />
    </SectionFrame>
  );
}

/** Página `/contacto`: datos de cada local, WhatsApp del negocio y formulario. */
export async function ContactPageBody({ slug, locale }: { slug: string; locale: PublicWebLocale }) {
  const { data, messages, translator, brand } = await loadSection(slug, locale);
  const t = translator('publicWeb.contactPage');
  const texts = contactPageTexts(t, data, locale);
  const jsonLd = buildSectionJsonLd(data, slug, locale, 'contacto', {
    name: texts.heading,
    description: texts.intro,
    faqs: [],
    crumb: t('breadcrumb'),
  });
  return (
    <SectionFrame
      slug={slug}
      locale={locale}
      section="contacto"
      data={data}
      messages={messages}
      jsonLd={jsonLd}
    >
      <ContactPageContent
        data={data}
        locale={locale}
        brand={brand}
        heading={texts.heading}
        intro={texts.intro}
      />
    </SectionFrame>
  );
}
