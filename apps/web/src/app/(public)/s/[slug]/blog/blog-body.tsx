'use client';

import {
  blogFaqItems,
  blogPlainText,
  blogPostingAuthor,
  blogReadingMinutes,
  splitBlogContent,
} from '@storageos/shared';
import Image from 'next/image';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import {
  blogHref,
  blogPostHref,
  facilityHref,
  landingHref,
  intlLocaleFor,
  type PublicWebLocale,
} from '../i18n/messages';
import { formatPrice } from '../price-format';
import { themeFor } from '../promo/promo-theme';
import { resolveSiteHref } from '../site-links';
import { webBaseUrl, webUrl } from '../site-url';

import { BlogContent } from './blog-content';
import { BlogMobileBar } from './blog-cta';

import type {
  PublicBlogFacilityLinkDto,
  PublicBlogListDto,
  PublicBlogPostDto,
  PublicBlogPostSummaryDto,
  PublicLandingDto,
} from '@storageos/shared';

import { safeJsonLd } from '@/lib/json-ld';

/**
 * Fecha de publicación en la zona horaria del negocio (como el resto de fechas
 * de la web: el servidor puede estar en otra zona).
 */
function publishedLabel(iso: string, locale: PublicWebLocale, timeZone: string): string {
  return new Date(iso).toLocaleDateString(intlLocaleFor(locale), {
    dateStyle: 'long',
    timeZone,
  });
}

/** `Blog` (con sus entradas) + `BreadcrumbList` del listado del blog. */
function buildBlogListJsonLd(data: PublicBlogListDto, slug: string, name: string) {
  const tenantBase = webBaseUrl(slug, data.customDomain);
  const orgId = `${tenantBase}/#organization`;
  const pageUrl = webUrl(slug, data.customDomain, { kind: 'blog' }).url;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Organization', '@id': orgId, name: data.tenantName, url: tenantBase },
      {
        '@type': 'Blog',
        '@id': `${pageUrl}#blog`,
        url: pageUrl,
        name,
        publisher: { '@id': orgId },
        inLanguage: 'es-ES',
        blogPost: data.posts.map((p) => ({
          '@type': 'BlogPosting',
          '@id': `${webUrl(slug, data.customDomain, { kind: 'post', slug: p.slug }).url}#post`,
          url: webUrl(slug, data.customDomain, { kind: 'post', slug: p.slug }).url,
          headline: p.title,
          ...(p.excerpt ? { description: p.excerpt } : {}),
          datePublished: p.publishedAt,
        })),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: data.tenantName, item: tenantBase },
          { '@type': 'ListItem', position: 2, name: 'Blog', item: pageUrl },
        ],
      },
    ],
  };
}

/** `BlogPosting` + `BreadcrumbList` de la entrada. */
function buildBlogPostJsonLd(data: PublicBlogPostDto, slug: string) {
  const tenantBase = webBaseUrl(slug, data.customDomain);
  const orgId = `${tenantBase}/#organization`;
  const pageUrl = webUrl(slug, data.customDomain, { kind: 'post', slug: data.post.slug }).url;
  // Exactamente las preguntas que se ven en la entrada (todas en un solo FAQPage).
  const faq = blogFaqItems(data.post.contentMarkdown);

  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Organization', '@id': orgId, name: data.tenantName, url: tenantBase },
      {
        '@type': 'BlogPosting',
        '@id': `${pageUrl}#post`,
        mainEntityOfPage: pageUrl,
        headline: data.post.title,
        // El resumen que se ve en el listado (y la descripción de la página).
        ...(data.post.seoDescription || data.post.excerpt
          ? { description: data.post.seoDescription || data.post.excerpt }
          : {}),
        ...(data.post.coverImageUrl
          ? {
              image: {
                '@type': 'ImageObject',
                url: data.post.coverImageUrl,
                caption: data.post.coverImageAlt,
              },
            }
          : {}),
        datePublished: data.post.publishedAt,
        dateModified: data.post.updatedAt,
        // Solo si la entrada lleva autor: no se inventa uno.
        ...(blogPostingAuthor(data.post.authorName)
          ? { author: blogPostingAuthor(data.post.authorName) }
          : {}),
        ...(data.post.categories.length > 0 ? { articleSection: data.post.categories } : {}),
        publisher: { '@id': orgId },
        // El texto lo escribe el negocio en español (D6): también en `/l/en/blog/…`,
        // cuya canónica es la entrada española.
        inLanguage: 'es-ES',
      },
      ...(faq.length > 0
        ? [
            {
              '@type': 'FAQPage',
              '@id': `${pageUrl}#faq`,
              url: pageUrl,
              inLanguage: 'es-ES',
              mainEntity: faq.map((item) => ({
                '@type': 'Question',
                name: item.question,
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: item.answer.split('\n').map(blogPlainText).filter(Boolean).join(' '),
                },
              })),
            },
          ]
        : []),
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: data.tenantName, item: tenantBase },
          { '@type': 'ListItem', position: 2, name: 'Blog', item: `${tenantBase}/blog` },
          { '@type': 'ListItem', position: 3, name: data.post.title, item: pageUrl },
        ],
      },
    ],
  };
}

/** Categorías de una entrada como etiquetas (sin enlace: no hay página de categoría). */
function CategoryChips({ categories }: { categories: string[] }) {
  if (categories.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-1.5">
      {categories.map((c) => (
        <li
          key={c}
          className="rounded-full border px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
        >
          {c}
        </li>
      ))}
    </ul>
  );
}

/**
 * Enlazado interno del blog → páginas de local (SEO: pasa autoridad de las
 * entradas, que suelen atraer tráfico long-tail, a las páginas que
 * convierten). Se omite si el tenant no tiene locales enlazables.
 */
function RelatedFacilities({
  facilities,
  slug,
  locale,
  customDomain,
}: {
  facilities: PublicBlogFacilityLinkDto[];
  slug: string;
  locale: PublicWebLocale;
  customDomain: string | null;
}) {
  const t = useTranslations('publicWeb.blog');
  const tCommon = useTranslations('publicWeb.common');
  if (facilities.length === 0) return null;
  return (
    <div className="mt-12 border-t pt-8">
      <h2 className="text-lg font-semibold tracking-tight">{t('relatedFacilitiesTitle')}</h2>
      <ul className="mt-4 grid gap-3 sm:grid-cols-2">
        {facilities.map((f) => (
          <li key={f.publicSlug}>
            <Link
              href={
                f.pagePath === ''
                  ? landingHref(slug, locale, customDomain)
                  : facilityHref(slug, f.pagePath ?? f.publicSlug, locale, customDomain)
              }
              className="block rounded-md border p-3 hover:border-primary hover:bg-muted/40"
            >
              <span className="font-medium">{f.name}</span>
              {f.city && <span className="text-muted-foreground"> · {f.city}</span>}
              {f.fromPriceMonthly != null && (
                <p className="mt-1 text-sm text-muted-foreground">
                  {tCommon('from')} {formatPrice(f.fromPriceMonthly, locale)}
                  {tCommon('perMonthVatIncl')}
                </p>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** «Te puede interesar»: las entradas relacionadas al final del post. */
function RelatedPosts({
  posts,
  slug,
  locale,
  customDomain,
}: {
  posts: PublicBlogPostSummaryDto[];
  slug: string;
  locale: PublicWebLocale;
  customDomain: string | null;
}) {
  const t = useTranslations('publicWeb.blog');
  if (posts.length === 0) return null;
  return (
    <section className="mt-12 border-t pt-8">
      <h2 className="text-lg font-semibold tracking-tight">{t('relatedPostsTitle')}</h2>
      <ul className="mt-4 grid gap-4 sm:grid-cols-3">
        {posts.map((post) => (
          <li key={post.slug}>
            <Link
              href={blogPostHref(slug, post.slug, locale, customDomain)}
              className="group block overflow-hidden rounded-md border hover:border-primary"
            >
              {post.coverImageUrl ? (
                <div className="relative aspect-video w-full">
                  <Image
                    src={post.coverImageUrl}
                    alt={post.coverImageAlt}
                    fill
                    loading="lazy"
                    sizes="(min-width: 640px) 240px, 100vw"
                    className="object-cover"
                  />
                </div>
              ) : null}
              <div className="p-3">
                <p className="font-medium group-hover:underline">{post.title}</p>
                {post.excerpt && (
                  <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{post.excerpt}</p>
                )}
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BlogListBody({
  data,
  slug,
  locale,
}: {
  data: PublicBlogListDto;
  slug: string;
  locale: PublicWebLocale;
}) {
  const t = useTranslations('publicWeb.blog');
  const jsonLd = buildBlogListJsonLd(data, slug, t('titleOf', { tenantName: data.tenantName }));
  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />
      <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
        {t('titleOf', { tenantName: data.tenantName })}
      </h1>
      <p className="mt-2 text-muted-foreground">{t('subtitle', { tenantName: data.tenantName })}</p>

      {data.posts.length === 0 ? (
        <p className="mt-10 text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="mt-8 space-y-8">
          {data.posts.map((post) => (
            <li key={post.slug} className="border-b pb-8 last:border-0">
              <Link
                href={blogPostHref(slug, post.slug, locale, data.customDomain)}
                className="grid grid-cols-1 gap-4 sm:grid-cols-[160px_1fr]"
              >
                {post.coverImageUrl ? (
                  <div className="relative aspect-video w-full overflow-hidden rounded-md border sm:aspect-square">
                    <Image
                      src={post.coverImageUrl}
                      alt={post.coverImageAlt}
                      fill
                      loading="lazy"
                      sizes="160px"
                      className="object-cover"
                    />
                  </div>
                ) : (
                  <div className="hidden sm:block" />
                )}
                <div>
                  <p className="text-xs text-muted-foreground">
                    <time dateTime={post.publishedAt}>
                      {publishedLabel(post.publishedAt, locale, data.timezone)}
                    </time>
                    {post.readingMinutes != null && (
                      <span> · {t('readingMinutes', { minutes: post.readingMinutes })}</span>
                    )}
                  </p>
                  <h2 className="mt-1 text-xl font-semibold tracking-tight hover:underline">
                    {post.title}
                  </h2>
                  <CategoryChips categories={post.categories} />
                  {post.excerpt && (
                    <p className="mt-2 text-sm text-muted-foreground">{post.excerpt}</p>
                  )}
                  <span className="mt-2 inline-block text-sm font-medium text-primary">
                    {t('readMore')} →
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <RelatedFacilities
        facilities={data.facilities}
        slug={slug}
        locale={locale}
        customDomain={data.customDomain}
      />
    </div>
  );
}

export function BlogPostBody({
  data,
  slug,
  locale,
  landing,
}: {
  data: PublicBlogPostDto;
  slug: string;
  locale: PublicWebLocale;
  /** Datos de la portada para los widgets del post (calculadora, tamaños, locales). */
  landing: PublicLandingDto | null;
}) {
  const t = useTranslations('publicWeb.blog');
  const p = data.post;
  const jsonLd = buildBlogPostJsonLd(data, slug);
  const hasLocalesWidget = splitBlogContent(p.contentMarkdown).some(
    (b) => b.type === 'widget' && b.widget === 'locales',
  );

  const ctx = {
    tenantSlug: slug,
    locale,
    customDomain: data.customDomain,
    webTemplate: data.webTemplate,
  };
  const settings = data.blogSettings ?? null;
  return (
    <article id="blog-post" className="mx-auto max-w-3xl px-4 py-10 sm:py-14">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: safeJsonLd(jsonLd) }} />

      <Link
        href={blogHref(slug, locale, data.customDomain)}
        className="text-sm text-muted-foreground hover:underline"
      >
        ← {t('backToBlog')}
      </Link>

      <h1 className="mt-4 text-3xl font-bold tracking-tight sm:text-4xl">{p.title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        <time dateTime={p.publishedAt}>
          {t('publishedOn', { date: publishedLabel(p.publishedAt, locale, data.timezone) })}
        </time>
        <span> · {t('readingMinutes', { minutes: blogReadingMinutes(p.contentMarkdown) })}</span>
        {p.authorName && <span> · {t('byAuthor', { name: p.authorName })}</span>}
      </p>
      <CategoryChips categories={p.categories} />

      {p.coverImageUrl && (
        <div className="relative mt-6 aspect-video w-full overflow-hidden rounded-md border">
          <Image
            src={p.coverImageUrl}
            alt={p.coverImageAlt}
            fill
            // Es la imagen principal de la página: se carga ya, no en diferido.
            priority
            sizes="768px"
            className="object-cover"
          />
        </div>
      )}

      <div className="mt-8">
        <BlogContent
          markdown={p.contentMarkdown}
          ctx={ctx}
          brandColor={data.brandColor}
          landing={landing}
          showToc={p.showToc ?? true}
          post={{ slug: p.slug, title: p.title }}
          coupons={data.coupons ?? []}
          endCta={settings?.endCta ?? null}
        />
      </div>

      <RelatedPosts
        posts={data.related}
        slug={slug}
        locale={locale}
        customDomain={data.customDomain}
      />

      {settings?.mobileBar && (
        <BlogMobileBar
          articleId="blog-post"
          cookieBanner={!!data.googleAnalyticsId}
          c={{
            ctx,
            theme: themeFor(data.webTemplate, data.brandColor),
            landing,
            post: { slug: p.slug, title: p.title },
            coupons: data.coupons ?? [],
            resolve: (href) => resolveSiteHref(href, landing ? { ...ctx, site: landing } : ctx),
            siteOrigin: data.customDomain ? webBaseUrl(slug, data.customDomain) : null,
          }}
        />
      )}

      {/* Si el post ya lleva el widget de locales, no se repite al final. */}
      {!hasLocalesWidget && (
        <RelatedFacilities
          facilities={data.facilities}
          slug={slug}
          locale={locale}
          customDomain={data.customDomain}
        />
      )}
    </article>
  );
}
