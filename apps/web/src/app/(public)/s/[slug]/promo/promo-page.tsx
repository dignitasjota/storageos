import { NextIntlClientProvider } from 'next-intl';

import { trackedFacilities } from '../commerce-data';
import { CommerceTracker } from '../commerce-tracker';
import { getPublicWebMessages, intlLocaleFor, publicWebClientMessages } from '../i18n/messages';
import { shareImages } from '../landing-shared';
import { webUrl } from '../site-url';
import { siteChromeTemplate, TenantSiteChrome } from '../tenant-site-chrome';
import { WebChatWidget } from '../web-chat-widget';
import { WhatsappFloatButton } from '../whatsapp-float-button';

import { PromoBody } from './promo-body';
import { themeFor } from './promo-theme';

import type { PublicPromoPageDto } from '@storageos/shared';
import type { Metadata } from 'next';

import { isTenantSubdomainRequest, withPublicHost } from '@/lib/seo/tenant-subdomain-request';
import { ApiUnavailableError, SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';
import { tenantRobots } from '@/lib/tenant-favicon';

/**
 * Resultado de buscar una landing: en vigor (`page`), que existe pero ya no se
 * sirve (`gone`: apagada, caducada, sin Web Premium), dirección antigua de una
 * landing (`movedTo`, con si tiene dirección corta) o que no existe.
 */
export type PromoLookup =
  | { page: PublicPromoPageDto }
  | { gone: true }
  | { movedTo: string; shortPath: boolean }
  | null;

/**
 * Landing en vigor (activarla o apagarla se nota al momento). Con un enlace de
 * vista previa se ve también en borrador. `viaShortPath`: la busca
 * por la dirección corta `/<nombre>` (solo valen las que la tienen activada).
 */
export async function lookupPromo(
  slug: string,
  promoSlug: string,
  opts: { preview?: string; viaShortPath?: boolean } = {},
): Promise<PromoLookup> {
  let res: Response;
  try {
    const qs = new URLSearchParams();
    if (opts.preview) qs.set('preview', opts.preview);
    if (opts.viaShortPath) qs.set('via', 'short');
    const q = qs.toString();
    res = await fetch(
      `${SERVER_API_URL}/public/landing/${encodeURIComponent(slug)}/promo/${encodeURIComponent(promoSlug)}${q ? `?${q}` : ''}`,
      // Sin caché: Next solo guarda las respuestas 200, así que al apagar o
      // caducar una landing seguiría sirviendo la versión anterior.
      { headers: internalApiHeaders(), cache: 'no-store' },
    );
  } catch {
    // Sin respuesta del API: error (5xx), no «no existe» ni la portada.
    throw new ApiUnavailableError(0);
  }
  if (res.ok) {
    const page = (await res.json()) as PublicPromoPageDto;
    return { page: { ...page, site: await withPublicHost(slug, page.site) } };
  }
  if (res.status === 404) {
    const body = (await res.json().catch(() => null)) as {
      code?: string;
      details?: { slug?: string; shortPath?: boolean };
    } | null;
    if (body?.code === 'promo_moved' && body.details?.slug) {
      return { movedTo: body.details.slug, shortPath: body.details.shortPath === true };
    }
    return body?.code === 'promo_not_available' ? { gone: true } : null;
  }
  throw new ApiUnavailableError(res.status);
}

/**
 * Dirección actual de una landing que cambió de nombre (para el 308), con lo
 * que traía la petición (orígenes de campaña, vista previa).
 */
export function movedPromoHref(
  slug: string,
  moved: { movedTo: string; shortPath: boolean },
  onCustomDomain: boolean,
  search: Record<string, string | string[] | undefined> = {},
): string {
  const segment = encodeURIComponent(moved.movedTo);
  const path = onCustomDomain
    ? moved.shortPath
      ? `/${segment}`
      : `/promo/${segment}`
    : `/s/${encodeURIComponent(slug)}/promo/${segment}`;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(search)) {
    for (const one of Array.isArray(v) ? v : v !== undefined ? [v] : []) qs.append(k, one);
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

/** Dirección canónica (`tenantWebAddress`): la corta si la tiene y su web está en un host. */
export function promoUrl(data: PublicPromoPageDto, slug: string): string {
  return webUrl(slug, data.site.customDomain, {
    kind: 'promo',
    slug: data.promo.slug,
    shortPath: data.promo.shortPath,
  }).url;
}

export async function buildPromoMetadata(
  data: PublicPromoPageDto,
  slug: string,
): Promise<Metadata> {
  const { promo, site } = data;
  const title = promo.seoTitle ?? `${promo.headline} · ${site.tenantName}`;
  const description =
    promo.seoDescription ||
    promo.subheadline ||
    (promo.content.offer.enabled
      ? promo.content.offer.highlight || promo.content.offer.title
      : '') ||
    site.tenantName;
  const url = promoUrl(data, slug);
  const images = promo.heroImageUrl ? { images: [promo.heroImageUrl] } : shareImages(site);
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    // La landing «indexable» sigue la regla del negocio (`tenantRobots`): con
    // «No indexar», en la demostración, de baja o en un subdominio, no se indexa.
    robots: promo.preview
      ? { index: false, follow: false }
      : await tenantRobots(slug, promo.indexable, await isTenantSubdomainRequest()),
    openGraph: {
      title,
      description,
      url,
      type: 'website',
      siteName: site.tenantName,
      locale: 'es_ES',
      // La foto de la landing o, sin ella, la imagen para redes del negocio (F9).
      ...images,
    },
    twitter: { card: 'summary_large_image', title, description, ...images },
  };
}

/** La landing completa con la cabecera, el pie y los botones flotantes de la web. */
export async function PromoPageView({ data }: { data: PublicPromoPageDto }) {
  const locale = 'es';
  const messages = await getPublicWebMessages(locale);
  const clientMessages = publicWebClientMessages(
    messages,
    await siteChromeTemplate(data.site.tenantSlug),
    'promo',
  );
  return (
    <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
      <TenantSiteChrome
        slug={data.site.tenantSlug}
        // Sin la portada, el marco común con el color de la landing.
        fallback={{
          ...data.site,
          brandColor: themeFor(data.site.webTemplate, data.site.brandColor).accent,
        }}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.site.googleAnalyticsId}
      >
        <PromoBody data={data} locale={locale} />
      </TenantSiteChrome>
      {!data.promo.preview && (
        <CommerceTracker
          list="promo"
          facilities={trackedFacilities(
            data.site.facilities.filter(
              (f) => data.promo.facilityIds.length === 0 || data.promo.facilityIds.includes(f.id),
            ),
            data.promo.unitTypeIds,
          )}
          promotion={{
            id: data.promo.slug,
            name: data.promo.headline,
            coupon: data.promo.coupon?.code ?? null,
          }}
        />
      )}
      <WhatsappFloatButton number={data.site.whatsappNumber} />
      <WebChatWidget
        slug={data.site.tenantSlug}
        enabled={data.site.webChatEnabled}
        tenantName={data.site.tenantName}
        brandColor={data.site.brandColor}
        customDomain={data.site.customDomain}
        aboveWhatsapp={!!data.site.whatsappNumber}
      />
    </NextIntlClientProvider>
  );
}
