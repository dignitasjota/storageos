import { NextIntlClientProvider } from 'next-intl';

import { BookPageBody } from './book-shared';
import { bookingMetadata, bookingQuery, getBookingAvailability } from './get-availability';

import type { Metadata } from 'next';

import {
  bookHref,
  getPublicWebMessages,
  intlLocaleFor,
} from '@/app/(public)/s/[slug]/i18n/messages';
import { TenantSiteChrome } from '@/app/(public)/s/[slug]/tenant-site-chrome';
import { WebChatWidget } from '@/app/(public)/s/[slug]/web-chat-widget';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return bookingMetadata(slug, 'es');
}

export default async function BookPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  // El cambio de idioma conserva lo elegido (local, tamaño, trastero guardado, cupón, origen).
  const query = bookingQuery(await searchParams);
  const messages = await getPublicWebMessages('es');
  const { data, error } = await getBookingAvailability(slug, 'es');
  return (
    <NextIntlClientProvider locale={intlLocaleFor('es')} messages={messages}>
      {data ? (
        <TenantSiteChrome
          slug={slug}
          locale="es"
          languageHrefBuilder={(l) => `${bookHref(slug, l)}${query}`}
          googleAnalyticsId={data.googleAnalyticsId}
          fallback={{
            tenantName: data.tenantName,
            tenantSlug: data.tenantSlug,
            brandColor: data.brandColor,
            logoUrl: data.logoUrl,
          }}
        >
          <BookPageBody slug={slug} locale="es" initialData={data} />
        </TenantSiteChrome>
      ) : null}
      {data ? (
        <WebChatWidget
          slug={data.tenantSlug}
          enabled={data.webChatEnabled}
          tenantName={data.tenantName}
          brandColor={data.brandColor}
          customDomain={data.customDomain}
          aboveWhatsapp={false}
          proactive
        />
      ) : (
        <BookPageBody slug={slug} locale="es" initialError={error} />
      )}
    </NextIntlClientProvider>
  );
}
