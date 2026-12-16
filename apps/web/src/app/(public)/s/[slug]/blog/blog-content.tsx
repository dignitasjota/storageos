'use client';

import {
  BLOG_TOC_MIN_H2,
  blogHeadingsByBlock,
  demoteBlogH1,
  splitBlogContent,
  BLOG_WIDGET_LABELS,
  type BlogEndCta,
  type PublicBlogCouponDto,
  type BlogWidget,
  tenantSizeParams,
  unitSizeKey,
} from '@storageos/shared';
import { ArrowRight, MapPin } from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { facilityPageHref } from '../facility-links';
import { trackEvent } from '../google-analytics';
import { bookHrefFor, type PublicWebLocale } from '../i18n/messages';
import { formatPrice, grossPrice, pricedTypes } from '../price-format';
import { themeFor } from '../promo/promo-theme';
import { resolveSiteHref, type SiteLinkContext } from '../site-links';
import { webBaseUrl } from '../site-url';
import { StorageCalculator } from '../storage-calculator';

import {
  BlogCtaBlockView,
  BlogEndCtaView,
  trackBlogCta,
  type BlogCtaContext,
  type BlogCtaPost,
} from './blog-cta';

import type { PublicLandingDto } from '@storageos/shared';

import {
  BlogCallout,
  BlogComparison,
  BlogFaq,
  BlogToc,
  BlogVideo,
  type BlogBlockLabels,
} from '@/components/blog/blog-blocks';
import { MarkdownView } from '@/components/public/markdown-view';

/**
 * Cuerpo de una entrada del blog: el Markdown con sus enlaces a la web
 * resueltos, los botones de llamada a la acción y los widgets (calculadora,
 * tamaños y precios, locales). Sin `landing` (la vista previa del panel), los
 * widgets salen como un recuadro con su nombre.
 */
export function BlogContent({
  markdown,
  ctx,
  brandColor,
  landing,
  showToc = false,
  post = null,
  coupons = null,
  endCta = null,
}: {
  markdown: string;
  ctx: SiteLinkContext;
  brandColor: string | null;
  landing: PublicLandingDto | null;
  /** Índice «En este artículo» al principio (con `BLOG_TOC_MIN_H2` subtítulos o más). */
  showToc?: boolean;
  /** La entrada (para medir sus clics y su formulario); sin ella, vista previa. */
  post?: BlogCtaPost | null;
  /** Cupones que se pueden usar (los demás no salen); null en la vista previa. */
  coupons?: PublicBlogCouponDto[] | null;
  /** Llamada a la acción del final (ajuste del blog); no sale si la entrada ya acaba en una tarjeta. */
  endCta?: BlogEndCta | null;
}) {
  const t = useTranslations('publicWeb.blog');
  const theme = themeFor(ctx.webTemplate, brandColor);
  const labels: BlogBlockLabels = {
    tocTitle: t('tocTitle'),
    videoTitle: (provider) => t('videoTitle', { provider }),
    calloutTip: t('calloutTip'),
    calloutWarning: t('calloutWarning'),
    calloutOffer: t('calloutOffer'),
  };
  const blocks = splitBlogContent(markdown);
  // Los `id` de los subtítulos son los mismos en el texto y en el índice.
  const headings = blogHeadingsByBlock(markdown);
  const toc = headings.flat();
  const withToc = showToc && toc.filter((h) => h.level === 2).length >= BLOG_TOC_MIN_H2;
  // Con los locales de la web, los enlaces `web:local/…` van a su página
  // pública (la de su ciudad si la sustituye), sin pasar por una redirección.
  const resolve = (href: string) =>
    resolveSiteHref(href, landing ? { ...ctx, site: landing } : ctx);
  // Origen de la web en su host (dominio propio o subdominio), o null en `/s/<slug>`.
  const siteOrigin = ctx.customDomain ? webBaseUrl(ctx.tenantSlug, ctx.customDomain) : null;
  const cta: BlogCtaContext = { ctx, theme, landing, post, coupons, resolve, siteOrigin };
  const renderMarkdown = (text: string) => (
    <MarkdownView content={text} resolveHref={resolve} siteOrigin={siteOrigin} />
  );
  const endsWithCard = blocks[blocks.length - 1]?.type === 'cta_card';
  return (
    <div className="space-y-6">
      {withToc && <BlogToc headings={toc} theme={theme} labels={labels} />}
      {blocks.map((block, i) => {
        if (block.type === 'markdown') {
          return (
            <MarkdownView
              key={i}
              // B12: el `#` se pinta como H2; la página ya tiene su H1 (el título).
              content={demoteBlogH1(block.text)}
              resolveHref={resolve}
              siteOrigin={siteOrigin}
              headings={headings[i]}
            />
          );
        }
        if (block.type === 'video') {
          return <BlogVideo key={i} embedUrl={block.embedUrl} theme={theme} labels={labels} />;
        }
        if (block.type === 'faq') {
          return (
            <BlogFaq key={i} items={block.items} theme={theme} renderMarkdown={renderMarkdown} />
          );
        }
        if (block.type === 'callout') {
          return (
            <BlogCallout
              key={i}
              kind={block.kind}
              text={block.text}
              theme={theme}
              labels={labels}
              renderMarkdown={renderMarkdown}
            />
          );
        }
        if (block.type === 'button') {
          const href = resolve(block.href);
          const external = href.startsWith('http') && !(siteOrigin && href.startsWith(siteOrigin));
          return (
            <div key={i}>
              <Link
                href={href}
                onClick={() => trackBlogCta(cta, 'button', block.href)}
                {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                className={`inline-flex items-center gap-2 px-5 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:opacity-90 ${theme.button} ${theme.upper ? 'uppercase tracking-wide' : ''}`}
                style={{ backgroundColor: theme.accent }}
              >
                {block.label}
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          );
        }
        if (
          block.type === 'cta_card' ||
          block.type === 'book_size' ||
          block.type === 'coupon' ||
          block.type === 'contact' ||
          block.type === 'lead_form'
        ) {
          return <BlogCtaBlockView key={i} block={block} c={cta} />;
        }
        if (block.type === 'comparison') {
          return <BlogComparison key={i} columns={block.columns} />;
        }
        // Los bloques del blog de trasteros.pro no salen en la web de un negocio.
        if (block.type === 'platform_widget' || block.type === 'signup') return null;
        return landing ? (
          <BlogWidgetView
            key={i}
            widget={block.widget}
            landing={landing}
            ctx={ctx}
            brand={theme.accent}
          />
        ) : (
          <div
            key={i}
            className="rounded-md border border-dashed bg-muted/40 p-4 text-sm text-muted-foreground"
          >
            {BLOG_WIDGET_LABELS[block.widget]}: en la web se verá con tus tamaños y precios reales.
          </div>
        );
      })}
      {endCta && !endsWithCard && <BlogEndCtaView cta={endCta} c={cta} />}
    </div>
  );
}

function BlogWidgetView({
  widget,
  landing,
  ctx,
  brand,
}: {
  widget: BlogWidget;
  landing: PublicLandingDto;
  ctx: SiteLinkContext;
  brand: string;
}) {
  const t = useTranslations('publicWeb.common');
  const locale: PublicWebLocale = ctx.locale;
  if (widget === 'calculadora') {
    // La calculadora trae su propio margen superior y su ancla.
    return (
      <div className="-mt-8">
        <StorageCalculator data={landing} brand={brand} locale={locale} />
      </div>
    );
  }
  const facilities = landing.facilities;
  if (facilities.length === 0) return null;
  if (widget === 'tamanos') {
    return (
      <div className="space-y-6 rounded-md border p-4">
        {facilities.map((f) => (
          <div key={f.id}>
            {facilities.length > 1 && <p className="font-semibold">{f.name}</p>}
            <BlogUnitTypes f={f} locale={locale} site={landing} brand={brand} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {facilities.map((f) => {
        const available = pricedTypes(f.unitTypes, { onlyAvailable: true });
        const from = available.length > 0 ? Math.min(...available.map((u) => grossPrice(u))) : null;
        const inner = (
          <>
            <span className="font-medium">{f.name}</span>
            {(f.address || f.city) && (
              <p className="mt-1 flex items-center gap-1 text-sm text-muted-foreground">
                <MapPin className="h-3.5 w-3.5" />
                {[f.address, f.city].filter(Boolean).join(', ')}
              </p>
            )}
            {from !== null && (
              <p className="mt-1 text-sm text-muted-foreground">
                {t('from')} {formatPrice(from, locale)} {t('perMonthVatIncl')}
              </p>
            )}
          </>
        );
        return (
          <li key={f.id}>
            {facilityPageHref(landing, f, locale) ? (
              <Link
                href={facilityPageHref(landing, f, locale)!}
                className="block rounded-md border p-3 hover:border-primary hover:bg-muted/40"
              >
                {inner}
              </Link>
            ) : (
              <div className="rounded-md border p-3">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Tamaños y precios del local dentro de una entrada del blog: sin el número de
 * trasteros libres (el texto del post dura más que la disponibilidad) y con un
 * enlace para contratar cada tamaño (la reserva sale con el local y el tamaño
 * ya elegidos). Un tamaño agotado lleva a la lista de espera.
 */
function BlogUnitTypes({
  f,
  locale,
  site,
  brand,
}: {
  f: PublicLandingDto['facilities'][number];
  locale: PublicWebLocale;
  site: PublicLandingDto;
  brand: string;
}) {
  const t = useTranslations('publicWeb.common');
  if (f.unitTypes.length === 0) {
    return <p className="mt-4 text-sm text-muted-foreground">{t('noAvailabilityShort')}</p>;
  }
  return (
    <ul className="mt-4 grid gap-2 sm:grid-cols-2">
      {f.unitTypes.map((unitType) => {
        const soldOut = unitType.available === 0;
        return (
          <li
            key={unitSizeKey(unitType)}
            className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
          >
            <span className="min-w-0">
              <span className="block font-medium">{unitType.name}</span>
              {soldOut ? (
                <span className="text-xs font-medium text-destructive">{t('soldOut')}</span>
              ) : (
                <span className="font-semibold">
                  {t('from')} {formatPrice(grossPrice(unitType), locale)}
                  <span className="text-xs font-normal text-muted-foreground">
                    {t('perMonthVatIncl')}
                  </span>
                </span>
              )}
            </span>
            {soldOut ? (
              <Link
                href={bookHrefFor(site, locale, {
                  facilityId: f.id,
                  unitTypeId: unitType.id,
                  areaM2: unitType.areaM2,
                  waitlist: true,
                })}
                onClick={() =>
                  trackEvent('waitlist_notify_click', {
                    location: 'blog',
                    ...tenantSizeParams(unitType),
                  })
                }
                className="shrink-0 text-xs font-medium text-primary underline-offset-2 hover:underline"
              >
                {t('notifyMe')}
              </Link>
            ) : (
              <Link
                href={bookHrefFor(site, locale, {
                  facilityId: f.id,
                  unitTypeId: unitType.id,
                  areaM2: unitType.areaM2,
                })}
                onClick={() =>
                  trackEvent('cta_reservar_click', {
                    location: 'blog_sizes',
                    ...tenantSizeParams(unitType),
                  })
                }
                className="shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold text-white"
                style={{ backgroundColor: brand }}
              >
                {t('hireThisSize')}
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}
