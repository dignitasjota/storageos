import { cityFromPageSlug, fillFacilityTexts } from '@storageos/shared';
import { notFound, permanentRedirect, redirect } from 'next/navigation';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import { buildCityMetadata, CityPageBody } from '../city/city-shared';
import {
  cityPageHref,
  facilityHref,
  getPublicWebMessages,
  intlLocaleFor,
  landingHref,
  publicWebClientMessages,
  type PublicWebLocale,
} from '../i18n/messages';
import { shareImages } from '../landing-shared';
import {
  buildPromoMetadata,
  lookupPromo,
  movedPromoHref,
  PromoPageView,
} from '../promo/promo-page';
import { themeFor } from '../promo/promo-theme';
import { tenantNotFoundMetadata } from '../tenant-not-found';
import { siteChromeTemplate, TenantSiteChrome } from '../tenant-site-chrome';
import { WebChatWidget } from '../web-chat-widget';
import { WhatsappFloatButton } from '../whatsapp-float-button';

import { FacilityBody } from './facility-body';
import { facilityDescription, facilityTitle, type PublicWebT } from './facility-seo';

import type { PublicFacilityLandingDto } from '@storageos/shared';
import type { Metadata } from 'next';

import { tenantSubdomainOrigin } from '@/lib/seo/tenant-subdomain';
import { withSubdomainHost } from '@/lib/seo/tenant-subdomain-request';
import { ApiUnavailableError, SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';
import { tenantRobots } from '@/lib/tenant-favicon';

const API_URL = SERVER_API_URL;

/** `movedTo`: dirección antigua de un local, que ahora está en otra. */
async function lookupFacility(
  slug: string,
  facility: string,
): Promise<PublicFacilityLandingDto | { movedTo: string } | null> {
  try {
    const res = await fetch(
      `${API_URL}/public/landing/${encodeURIComponent(slug)}/${encodeURIComponent(facility)}`,
      { headers: internalApiHeaders(), next: { revalidate: 60 } },
    );
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as {
        code?: string;
        details?: { slug?: string };
      } | null;
      return body?.code === 'facility_moved' && body.details?.slug
        ? { movedTo: body.details.slug }
        : null;
    }
    if (!res.ok) throw new ApiUnavailableError(res.status);
    // Variables de dato real ({precio_desde}…) de sus textos (SEO web F6).
    // En su subdominio, las direcciones de la web van con ese host (no `/s/<slug>`).
    return await withSubdomainHost(
      slug,
      fillFacilityTexts((await res.json()) as PublicFacilityLandingDto),
    );
  } catch (err) {
    // Caído o sin respuesta: error (5xx), no «no existe» (404), para que los
    // buscadores no den de baja la web por una caída.
    throw err instanceof ApiUnavailableError ? err : new ApiUnavailableError(0);
  }
}

export async function getFacility(
  slug: string,
  facility: string,
): Promise<PublicFacilityLandingDto | null> {
  const found = await lookupFacility(slug, facility);
  return found && 'movedTo' in found ? null : found;
}

/** `hreflang` alternates es/en + x-default, absolutos si hay dominio propio. */
function languageAlternates(
  data: Pick<PublicFacilityLandingDto, 'customDomain'>,
  slug: string,
  facilitySlug: string,
): Record<string, string> {
  const base = data.customDomain
    ? `https://${data.customDomain}/${facilitySlug}`
    : `/s/${slug}/${facilitySlug}`;
  return {
    es: base,
    en: data.customDomain
      ? `https://${data.customDomain}/l/en/${facilitySlug}`
      : `/s/${slug}/l/en/${facilitySlug}`,
    'x-default': base,
  };
}

/**
 * Landing de promoción con dirección corta: solo en el dominio propio (la
 * cabecera del middleware lo confirma) y en español. Un local o una página de
 * ciudad con el mismo nombre ganan, porque se buscan antes.
 */
async function shortPathPromo(
  slug: string,
  segment: string,
  locale: PublicWebLocale,
  onCustomDomain: boolean,
) {
  if (locale !== 'es' || !onCustomDomain) return null;
  return lookupPromo(slug, segment, { viaShortPath: true });
}

export async function buildFacilityMetadata(
  slug: string,
  facilitySlug: string,
  locale: PublicWebLocale,
  /** Visto desde el dominio propio (la página lo sabe por la cabecera del middleware). */
  onCustomDomain = false,
  /** Petición por el subdominio del negocio (SEO web D4). */
  subdomain = false,
): Promise<Metadata> {
  // `trasteros-en-<ciudad>`: página de la ciudad (si el negocio la tiene). Se
  // mira antes que el local: ningún local puede llamarse así, y preguntar al
  // API por él daba un 404 que Next no guarda en caché (una llamada en cada visita).
  const isCityPath = cityFromPageSlug(facilitySlug) !== null;
  if (isCityPath) {
    const city = await buildCityMetadata(slug, facilitySlug, locale);
    if (city) return city;
  }
  const found = isCityPath ? null : await lookupFacility(slug, facilitySlug);
  if (found && 'movedTo' in found) return { robots: { index: false, follow: true } };
  const data = found;
  if (!data) {
    const promo = await shortPathPromo(slug, facilitySlug, locale, onCustomDomain);
    if (promo && 'page' in promo) return buildPromoMetadata(promo.page, slug);
    return tenantNotFoundMetadata(slug, locale);
  }
  // Único local de su ciudad: la buena es la página de la ciudad (redirige).
  // La ficha redirige a la página de su ciudad (si la tiene): no se indexa.
  const cityRedirect = data.areaPage;
  if (cityRedirect) return { robots: { index: false, follow: true } };
  const f = data.facility;
  // Título y descripción propios de la ficha (en español; con sus datos de hoy, F5/F6).
  const own = locale === 'es' ? f : null;
  const t = createTranslator({
    locale: intlLocaleFor(locale),
    messages: await getPublicWebMessages(locale),
    namespace: 'publicWeb',
  }) as unknown as PublicWebT;
  // Localidad, tamaños y precio en el título y la descripción (lo que se busca).
  const title = own?.seoTitle || facilityTitle(f, data.tenantName, locale);
  const description = own?.seoDescription || facilityDescription(t, f, data.tenantName, locale);
  // En el subdominio del negocio la canónica es ese mismo host, nunca trasteros.pro.
  const origin = !data.customDomain && subdomain ? tenantSubdomainOrigin(slug) : null;
  const base = data.customDomain
    ? `https://${data.customDomain}/${facilitySlug}`
    : origin
      ? `${origin}/${facilitySlug}`
      : `/s/${slug}/${facilitySlug}`;
  // Con un solo local, la portada es la página principal (esta repite su contenido).
  const canonical = data.singleFacility
    ? origin
      ? locale === 'en'
        ? `${origin}/l/en`
        : `${origin}/`
      : landingHref(slug, locale, data.customDomain)
    : locale === 'en'
      ? data.customDomain
        ? `https://${data.customDomain}/l/en/${facilitySlug}`
        : origin
          ? `${origin}/l/en/${facilitySlug}`
          : `/s/${slug}/l/en/${facilitySlug}`
      : base;
  // La imagen para redes de la web (la subida o la generada), en su dominio.
  const share = shareImages(data);
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    // Con un solo local la canónica es la portada: sin `hreflang` hacia esta
    // ficha, que no es la versión que se indexa.
    alternates: data.singleFacility
      ? { canonical }
      : { canonical, languages: languageAlternates(data, slug, facilitySlug) },
    robots: await tenantRobots(slug, true, subdomain),
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      url: canonical,
      ...share,
    },
    twitter: { card: 'summary_large_image', title, description, ...share },
  };
}

/**
 * Cuerpo de la ficha de local, parametrizado por `locale` — lo comparten la
 * ruta por defecto (`/s/[slug]/[facility]`, español) y la ruta con segmento
 * de idioma (`/s/[slug]/l/[locale]/[facility]`).
 */
export async function FacilityPageBody({
  slug,
  facilitySlug,
  locale,
  onCustomDomain = false,
}: {
  slug: string;
  facilitySlug: string;
  locale: PublicWebLocale;
  /** Visto desde el dominio propio: habilita la dirección corta de las landings. */
  onCustomDomain?: boolean;
}) {
  // `trasteros-en-<ciudad>`: la página de la ciudad, sin preguntar por un local
  // con ese nombre (no puede existir).
  if (cityFromPageSlug(facilitySlug)) {
    return <CityPageBody slug={slug} pageSlug={facilitySlug} locale={locale} />;
  }
  const raw = await lookupFacility(slug, facilitySlug);
  if (raw && 'movedTo' in raw) {
    const segment = encodeURIComponent(raw.movedTo);
    permanentRedirect(
      !onCustomDomain
        ? facilityHref(slug, raw.movedTo, locale)
        : locale === 'es'
          ? `/${segment}`
          : `/l/${locale}/${segment}`,
    );
  }
  if (!raw) {
    // Dirección corta de una landing de promoción (`/<nombre>` en el dominio propio).
    const promo = await shortPathPromo(slug, facilitySlug, locale, onCustomDomain);
    if (promo && 'page' in promo) return <PromoPageView data={promo.page} />;
    // Dirección corta antigua de una landing que cambió de nombre: 308 a la actual.
    if (promo && 'movedTo' in promo) permanentRedirect(movedPromoHref(slug, promo, true));
    // Una landing que existió y ya no está en vigor (apagada, caducada): a la
    // portada. Lo que no existe da 404 (antes, cualquier dirección iba a la portada).
    if (promo && 'gone' in promo) redirect('/');
    notFound();
  }
  // Único local de su ciudad: la página de la ciudad muestra esta ficha.
  if (raw.areaPage) {
    permanentRedirect(cityPageHref(slug, raw.areaPage.slug, locale, raw.customDomain));
  }
  // El color de la plantilla si el negocio no ha elegido uno (como la portada).
  const data = { ...raw, brandColor: themeFor(raw.webTemplate, raw.brandColor).accent };
  const messages = await getPublicWebMessages(locale);
  const clientMessages = publicWebClientMessages(messages, await siteChromeTemplate(slug));

  return (
    <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
      <TenantSiteChrome
        slug={slug}
        fallback={data}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
        languageHrefBuilder={(l) => facilityHref(slug, facilitySlug, l, data.customDomain)}
      >
        <FacilityBody data={data} slug={slug} facilitySlug={facilitySlug} locale={locale} />
      </TenantSiteChrome>
      <WhatsappFloatButton number={data.whatsappNumber} facilityName={data.facility.name} />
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
