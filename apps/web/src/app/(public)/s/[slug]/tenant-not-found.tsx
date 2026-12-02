import Link from 'next/link';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import { isFramedTemplate } from './framed-template-names';
import { FramedTemplate } from './framed-templates';
import { HtmlLang } from './html-lang';
import {
  bookHrefFor,
  getPublicWebMessages,
  intlLocaleFor,
  landingHref,
  publicWebClientMessages,
  type PublicWebLocale,
} from './i18n/messages';
import { getLanding } from './landing-shared';
import { themeFor } from './promo/promo-theme';
import { TenantWebChrome } from './tenant-web-chrome';

import type { PublicLandingDto } from '@storageos/shared';
import type { Metadata } from 'next';

/**
 * ¿De qué negocio es la página que no existe? En su dominio propio o subdominio
 * lo dice la cabecera del middleware; en la plataforma, la ruta pedida
 * (`/s/<slug>/…` o `/book/<slug>/…`). Null si no se sabe: página neutral.
 */
export function tenantSlugForNotFound(headers: {
  get(name: string): string | null;
}): string | null {
  const fromDomain = headers.get('x-storageos-tenant-slug');
  if (fromDomain) return fromDomain;
  const match = /^\/(?:s|book)\/([^/]+)/.exec(headers.get('x-storageos-pathname') ?? '');
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** Idioma de la página que no existe: inglés si la ruta lleva `/l/en`. */
export function localeForNotFound(headers: { get(name: string): string | null }): PublicWebLocale {
  return /(^|\/)l\/en(\/|$)/.test(headers.get('x-storageos-pathname') ?? '') ? 'en' : 'es';
}

/** La web del negocio para pintar su 404, o null si no existe o no se puede cargar. */
export async function landingForNotFound(slug: string): Promise<PublicLandingDto | null> {
  const landing = await getLanding(slug).catch(() => null);
  // Una web externa (proxy) no pasa por nuestras plantillas: 404 neutral.
  if (!landing || landing.webTemplate === 'external') return null;
  return landing;
}

/**
 * Metadatos de una página de la web del negocio que no existe: los que pone la
 * propia página cuando llama a `notFound()` (los de la 404 de Next solo valen
 * para las rutas que no casan con ninguna). Con su nombre si el negocio existe.
 */
export async function tenantNotFoundMetadata(
  slug: string,
  locale: PublicWebLocale,
): Promise<Metadata> {
  const landing = await landingForNotFound(slug);
  if (!landing) {
    return {
      title: { absolute: locale === 'en' ? 'Not found' : 'No encontrado' },
      robots: { index: false },
    };
  }
  const title =
    locale === 'en'
      ? `Page not found · ${landing.tenantName}`
      : `Página no encontrada · ${landing.tenantName}`;
  return {
    title: { absolute: title },
    // Sin la descripción ni las tarjetas de TrasterOS del layout raíz.
    description: title,
    openGraph: { title, siteName: landing.tenantName, type: 'website' },
    twitter: { card: 'summary', title },
    robots: { index: false, follow: false },
  };
}

/**
 * Página 404 con la marca del negocio (SEO web F9): la cabecera y el pie de su
 * web, y enlaces a su portada y a la reserva. Se sirve con código 404 (es la
 * página `not-found` de Next). Sin Google Analytics: una dirección que no
 * existe no es una visita de su web y no debe medirse como tal.
 */
export async function TenantNotFoundPage({
  landing,
  locale,
}: {
  landing: PublicLandingDto;
  locale: PublicWebLocale;
}) {
  const data: PublicLandingDto = { ...landing, googleAnalyticsId: null, areaPages: [] };
  const messages = await getPublicWebMessages(locale);
  const t = createTranslator({
    locale: intlLocaleFor(locale),
    messages,
    namespace: 'publicWeb.notFound',
  });
  const theme = themeFor(data.webTemplate, data.brandColor);
  const home = landingHref(data.tenantSlug, locale, data.customDomain);
  const book = bookHrefFor(data, locale);

  const body = (
    <section
      className={`flex flex-1 flex-col items-center justify-center gap-6 px-4 py-20 text-center ${
        theme.dark ? 'bg-neutral-950 text-neutral-100' : ''
      }`}
    >
      <p className="text-sm font-semibold uppercase tracking-wider" style={{ color: theme.accent }}>
        {t('kicker')}
      </p>
      <h1
        className={`text-3xl font-bold tracking-tight sm:text-4xl ${theme.upper ? 'uppercase' : ''}`}
      >
        {t('title')}
      </h1>
      <p className="max-w-md text-muted-foreground">{t('text', { tenantName: data.tenantName })}</p>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <Link
          href={home}
          className={`inline-flex items-center px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:brightness-95 ${theme.button} ${theme.upper ? 'uppercase tracking-wider' : ''}`}
          style={{ backgroundColor: theme.accent }}
        >
          {t('home')}
        </Link>
        <Link
          href={book}
          className={`inline-flex items-center border px-5 py-2.5 text-sm font-semibold transition hover:bg-black/5 ${theme.button} ${theme.upper ? 'uppercase tracking-wider' : ''}`}
          style={{ borderColor: theme.accent, color: theme.accent }}
        >
          {t('book')}
        </Link>
      </div>
    </section>
  );

  return (
    <NextIntlClientProvider
      locale={intlLocaleFor(locale)}
      messages={publicWebClientMessages(messages, data.webTemplate)}
    >
      {isFramedTemplate(data.webTemplate) ? (
        <>
          <HtmlLang locale={locale} />
          <FramedTemplate template={data.webTemplate} data={data} locale={locale}>
            {body}
          </FramedTemplate>
        </>
      ) : (
        <TenantWebChrome data={data} locale={locale} hasBlog={data.hasBlog}>
          {body}
        </TenantWebChrome>
      )}
    </NextIntlClientProvider>
  );
}
