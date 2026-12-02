import { tenantLanguageLinks, tenantPageTranslated } from '@storageos/shared';
import { notFound, permanentRedirect } from 'next/navigation';
import { NextIntlClientProvider } from 'next-intl';

import {
  blogHref,
  blogPostHref,
  getPublicWebMessages,
  intlLocaleFor,
  publicWebClientMessages,
  type PublicWebLocale,
} from '../i18n/messages';
import { fitDescription, fitTitle, getLanding, tenantShareImages } from '../landing-shared';
import { webUrl } from '../site-url';
import { tenantNotFoundMetadata } from '../tenant-not-found';
import { siteChromeTemplate, TenantSiteChrome } from '../tenant-site-chrome';

import { BlogListBody, BlogPostBody } from './blog-body';

import type { PublicBlogListDto, PublicBlogPostDto } from '@storageos/shared';
import type { Metadata } from 'next';

import { withPublicHost } from '@/lib/seo/tenant-subdomain-request';
import { ApiUnavailableError, SERVER_API_URL, internalApiHeaders } from '@/lib/server-api';
import { tenantRobots } from '@/lib/tenant-favicon';

const API_URL = SERVER_API_URL;

export async function getBlogList(slug: string): Promise<PublicBlogListDto | null> {
  try {
    const res = await fetch(`${API_URL}/public/landing/${encodeURIComponent(slug)}/blog`, {
      headers: internalApiHeaders(),
      next: { revalidate: 60 },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new ApiUnavailableError(res.status);
    return await withPublicHost(slug, (await res.json()) as PublicBlogListDto);
  } catch (err) {
    // Caído o sin respuesta: error (5xx), no «no existe» (404), para que los
    // buscadores no den de baja la web por una caída.
    throw err instanceof ApiUnavailableError ? err : new ApiUnavailableError(0);
  }
}

/** Dirección antigua de una entrada: la actual (y el dominio propio, si lo hay). */
type BlogPostMoved = { movedTo: string; customDomain: string | null };

async function lookupBlogPost(
  slug: string,
  postSlug: string,
): Promise<PublicBlogPostDto | BlogPostMoved | null> {
  try {
    const res = await fetch(
      `${API_URL}/public/landing/${encodeURIComponent(slug)}/blog/${encodeURIComponent(postSlug)}`,
      // Sin caché: Next solo guarda las respuestas 200, así que una entrada
      // despublicada o con otra dirección seguiría saliendo (sin el 404 ni el
      // 308) en las direcciones ya visitadas (como las landings de promoción).
      { headers: internalApiHeaders(), cache: 'no-store' },
    );
    if (res.status === 404) {
      const body = (await res.json().catch(() => null)) as {
        code?: string;
        details?: { slug?: string; customDomain?: string | null };
      } | null;
      return body?.code === 'blog_post_moved' && body.details?.slug
        ? { movedTo: body.details.slug, customDomain: body.details.customDomain ?? null }
        : null;
    }
    if (!res.ok) throw new ApiUnavailableError(res.status);
    return await withPublicHost(slug, (await res.json()) as PublicBlogPostDto);
  } catch (err) {
    // Caído o sin respuesta: error (5xx), no «no existe» (404), para que los
    // buscadores no den de baja la web por una caída.
    throw err instanceof ApiUnavailableError ? err : new ApiUnavailableError(0);
  }
}

export async function getBlogPost(
  slug: string,
  postSlug: string,
): Promise<PublicBlogPostDto | null> {
  const found = await lookupBlogPost(slug, postSlug);
  return found && 'movedTo' in found ? null : found;
}

/**
 * Canónica del listado del blog (D6): lo escribe el negocio en español (títulos
 * y resúmenes), así que la versión `/l/en/blog` no se ofrece como inglesa: su
 * canónica es la española y no lleva `hreflang`.
 */
function listLanguageLinks(
  data: Pick<PublicBlogListDto, 'customDomain'>,
  slug: string,
  locale: PublicWebLocale,
) {
  return tenantLanguageLinks(
    {
      es: webUrl(slug, data.customDomain, { kind: 'blog' }, 'es').url,
      en: webUrl(slug, data.customDomain, { kind: 'blog' }, 'en').url,
    },
    locale,
    tenantPageTranslated('blog_list'),
  );
}

export async function buildBlogListMetadata(
  slug: string,
  locale: PublicWebLocale,
  subdomain = false,
): Promise<Metadata> {
  const data = await getBlogList(slug);
  if (!data) return tenantNotFoundMetadata(slug, locale);
  const title =
    locale === 'en'
      ? fitTitle([`Storage tips and news · ${data.tenantName} blog`, `${data.tenantName} blog`])
      : fitTitle([
          `Consejos y novedades sobre trasteros · Blog de ${data.tenantName}`,
          `Blog de ${data.tenantName}`,
        ]);
  const description = fitDescription(
    locale === 'en'
      ? `Tips for choosing the right storage unit size, packing and storing your things, and news from ${data.tenantName}.`
      : `Consejos para elegir el tamaño de trastero, guardar bien tus cosas y aprovechar el espacio, y novedades de ${data.tenantName}.`,
  );
  const alternates = listLanguageLinks(data, slug, locale);
  const share = await tenantShareImages(slug);
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    alternates,
    robots: await tenantRobots(slug, true, subdomain),
    openGraph: {
      title,
      description,
      type: 'website',
      siteName: data.tenantName,
      locale: locale === 'en' ? 'en_GB' : 'es_ES',
      url: alternates.canonical,
      ...share,
    },
    twitter: { card: 'summary_large_image', title, description, ...share },
  };
}

/**
 * Canónica de la entrada (D6): el texto lo escribe el negocio en español, así
 * que `/l/en/blog/<entrada>` no es una versión inglesa: canónica a la española
 * y sin `hreflang`. Absolutas si hay dominio propio verificado (el proxy de
 * dominio propio reescribe `/blog/<postSlug>`, 2 segmentos).
 */
function postLanguageLinks(
  data: Pick<PublicBlogPostDto, 'customDomain'>,
  slug: string,
  postSlug: string,
  locale: PublicWebLocale,
) {
  const page = { kind: 'post', slug: postSlug } as const;
  return tenantLanguageLinks(
    {
      es: webUrl(slug, data.customDomain, page, 'es').url,
      en: webUrl(slug, data.customDomain, page, 'en').url,
    },
    locale,
    tenantPageTranslated('blog_post'),
  );
}

export async function buildBlogPostMetadata(
  slug: string,
  postSlug: string,
  locale: PublicWebLocale,
  subdomain = false,
): Promise<Metadata> {
  const found = await lookupBlogPost(slug, postSlug);
  // Dirección antigua: la página redirige (308); no se indexa.
  if (found && 'movedTo' in found) return { robots: { index: false, follow: true } };
  const data = found;
  if (!data) return tenantNotFoundMetadata(slug, locale);
  const p = data.post;
  // Sin foto de portada, la imagen para redes que subió el negocio (SEO web F9).
  const fallback = p.coverImageUrl ? {} : await tenantShareImages(slug);
  const title = p.seoTitle || `${p.title} · ${data.tenantName}`;
  const description = p.seoDescription || p.excerpt || `${p.title} · ${data.tenantName}`;
  const alternates = postLanguageLinks(data, slug, postSlug, locale);
  const images = p.coverImageUrl
    ? { images: [{ url: p.coverImageUrl, alt: p.coverImageAlt }] }
    : fallback;
  return {
    // Sin la plantilla «· TrasterOS» del layout raíz: es la web del tenant.
    title: { absolute: title },
    description,
    alternates,
    robots: await tenantRobots(slug, true, subdomain),
    openGraph: {
      title,
      description,
      type: 'article',
      siteName: data.tenantName,
      // El texto de la entrada está en español también en `/l/en/blog/…` (D6).
      locale: 'es_ES',
      url: alternates.canonical,
      ...images,
      publishedTime: p.publishedAt,
      modifiedTime: p.updatedAt,
    },
    twitter: {
      card: 'images' in images && images.images ? 'summary_large_image' : 'summary',
      title,
      description,
      ...images,
    },
  };
}

export async function BlogListPageBody({
  slug,
  locale,
}: {
  slug: string;
  locale: PublicWebLocale;
}) {
  const data = await getBlogList(slug);
  if (!data) notFound();
  const messages = await getPublicWebMessages(locale);
  const clientMessages = publicWebClientMessages(messages, await siteChromeTemplate(slug));
  // La misma cabecera y el mismo pie que la portada.
  return (
    <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
      <TenantSiteChrome
        slug={slug}
        fallback={data}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
        languageHrefBuilder={(l) => blogHref(slug, l, data.customDomain)}
      >
        <BlogListBody data={data} slug={slug} locale={locale} />
      </TenantSiteChrome>
    </NextIntlClientProvider>
  );
}

export async function BlogPostPageBody({
  slug,
  postSlug,
  locale,
}: {
  slug: string;
  postSlug: string;
  locale: PublicWebLocale;
}) {
  const [found, landing] = await Promise.all([
    lookupBlogPost(slug, postSlug),
    getLanding(slug).catch(() => null),
  ]);
  // Dirección antigua de la entrada: 308 a la actual (con el dominio propio si lo hay).
  if (found && 'movedTo' in found) {
    permanentRedirect(blogPostHref(slug, found.movedTo, locale, found.customDomain));
  }
  const data = found;
  if (!data) notFound();
  const messages = await getPublicWebMessages(locale);
  const clientMessages = publicWebClientMessages(messages, landing?.webTemplate ?? null);
  // La misma cabecera y el mismo pie que la portada; los datos de la portada
  // también alimentan los widgets del post.
  return (
    <NextIntlClientProvider locale={intlLocaleFor(locale)} messages={clientMessages}>
      <TenantSiteChrome
        slug={slug}
        fallback={data}
        locale={locale}
        hideReserve={false}
        googleAnalyticsId={data.googleAnalyticsId}
        languageHrefBuilder={(l) => blogPostHref(slug, postSlug, l, data.customDomain)}
      >
        {/* Sin el texto de las páginas de zona: no hace falta en el navegador. */}
        <BlogPostBody
          data={data}
          slug={slug}
          locale={locale}
          landing={landing ? { ...landing, areaPages: [] } : null}
        />
      </TenantSiteChrome>
    </NextIntlClientProvider>
  );
}
