'use client';

import {
  BLOG_TOC_MIN_H2,
  blogHeadingsByBlock,
  demoteBlogH1,
  splitBlogContent,
  BLOG_WIDGET_LABELS,
  type BlogCalloutKind,
  type BlogEndCta,
  type PublicBlogCouponDto,
  type BlogComparisonColumn,
  type BlogFaqItem,
  type BlogHeading,
  type BlogWidget,
  tenantSizeParams,
} from '@storageos/shared';
import {
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  Lightbulb,
  ListOrdered,
  MapPin,
  Tag,
} from 'lucide-react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { facilityPageHref } from '../facility-links';
import { trackEvent } from '../google-analytics';
import { bookHrefFor, type PublicWebLocale } from '../i18n/messages';
import { formatPrice, grossPrice, pricedTypes } from '../price-format';
import { softAccent, themeFor, type PromoTheme } from '../promo/promo-theme';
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
  const theme = themeFor(ctx.webTemplate, brandColor);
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
  const endsWithCard = blocks[blocks.length - 1]?.type === 'cta_card';
  return (
    <div className="space-y-6">
      {withToc && <BlogToc headings={toc} theme={theme} />}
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
          return <BlogVideo key={i} embedUrl={block.embedUrl} theme={theme} />;
        }
        if (block.type === 'faq') {
          return (
            <BlogFaq
              key={i}
              items={block.items}
              theme={theme}
              resolve={resolve}
              siteOrigin={siteOrigin}
            />
          );
        }
        if (block.type === 'callout') {
          return (
            <BlogCallout
              key={i}
              kind={block.kind}
              text={block.text}
              theme={theme}
              resolve={resolve}
              siteOrigin={siteOrigin}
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
            key={unitType.id}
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
                href={bookHrefFor(site, locale, { facilityId: f.id, unitTypeId: unitType.id })}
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

/** Columnas de la rejilla según cuántas haya (en el móvil, 2 o 1 por fila). */
const COMPARISON_GRID: Record<number, string> = {
  2: 'grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-3',
  4: 'grid-cols-2 sm:grid-cols-4',
};

/**
 * Comparativa dentro de un post: una celda por columna con su imagen, el título
 * (h3) y el subtítulo (h4). El texto alternativo de la imagen es el título.
 */
function BlogComparison({ columns }: { columns: BlogComparisonColumn[] }) {
  return (
    <div
      className={`grid gap-px overflow-hidden rounded-md border bg-border ${
        COMPARISON_GRID[columns.length] ?? 'grid-cols-2'
      }`}
    >
      {columns.map((c, i) => (
        <div key={i} className="flex flex-col bg-background">
          {c.imageUrl ? (
            // Imágenes del tenant o de fuera (https): sin optimizar con next/image.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={c.imageUrl}
              alt={c.title}
              loading="lazy"
              className="aspect-[4/3] w-full object-cover"
            />
          ) : null}
          <div className="space-y-1 p-3 text-center">
            <h3 className="text-base font-semibold text-foreground">{c.title}</h3>
            {c.subtitle && <h4 className="text-sm text-muted-foreground">{c.subtitle}</h4>}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * «En este artículo»: enlaces a los subtítulos. En el móvil va plegado (un
 * desplegable); en pantallas grandes, abierto.
 */
function BlogToc({ headings, theme }: { headings: BlogHeading[]; theme: PromoTheme }) {
  const t = useTranslations('publicWeb.blog');
  const list = (
    <ol className="mt-3 space-y-1.5 text-sm">
      {headings.map((h) => (
        <li key={h.id} className={h.level === 3 ? 'pl-4' : ''}>
          <a
            href={`#${h.id}`}
            className={`underline-offset-2 hover:underline ${
              h.level === 3 ? 'text-muted-foreground' : 'font-medium text-foreground'
            }`}
          >
            {h.text}
          </a>
        </li>
      ))}
    </ol>
  );
  const box = `border bg-muted/30 p-4 ${theme.radius}`;
  const title = (
    <span
      className={`flex items-center gap-2 text-sm font-semibold text-foreground ${
        theme.upper ? 'uppercase tracking-wide' : ''
      }`}
    >
      <ListOrdered className="h-4 w-4" style={{ color: theme.accent }} aria-hidden />
      {t('tocTitle')}
    </span>
  );
  return (
    <>
      <details className={`group md:hidden ${box}`}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
          {title}
          <ChevronDown
            className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180"
            aria-hidden
          />
        </summary>
        <nav aria-label={t('tocTitle')}>{list}</nav>
      </details>
      <nav aria-label={t('tocTitle')} className={`hidden md:block ${box}`}>
        {title}
        {list}
      </nav>
    </>
  );
}

/** Vídeo de YouTube o Vimeo (la dirección ya pasó por `toEmbedVideoUrl`). */
function BlogVideo({ embedUrl, theme }: { embedUrl: string; theme: PromoTheme }) {
  const t = useTranslations('publicWeb.blog');
  const provider = embedUrl.includes('vimeo.com') ? 'Vimeo' : 'YouTube';
  return (
    <div className={`relative aspect-video w-full overflow-hidden bg-muted ${theme.radius}`}>
      <iframe
        src={embedUrl}
        title={t('videoTitle', { provider })}
        loading="lazy"
        allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
        referrerPolicy="strict-origin-when-cross-origin"
        allowFullScreen
        className="absolute inset-0 h-full w-full border-0"
      />
    </div>
  );
}

/** Preguntas frecuentes de la entrada: un desplegable por pregunta. */
function BlogFaq({
  items,
  theme,
  resolve,
  siteOrigin,
}: {
  items: BlogFaqItem[];
  theme: PromoTheme;
  resolve: (href: string) => string;
  siteOrigin: string | null;
}) {
  return (
    <div className={`divide-y overflow-hidden border ${theme.radius}`}>
      {items.map((item, i) => (
        <details key={i} className="group bg-background">
          <summary className="flex cursor-pointer list-none items-start justify-between gap-3 px-4 py-3 text-sm font-semibold text-foreground hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
            <span>{item.question}</span>
            <ChevronDown
              className="mt-0.5 h-4 w-4 shrink-0 transition-transform group-open:rotate-180"
              style={{ color: theme.accent }}
              aria-hidden
            />
          </summary>
          <div className="px-4 pb-4">
            <MarkdownView content={item.answer} resolveHref={resolve} siteOrigin={siteOrigin} />
          </div>
        </details>
      ))}
    </div>
  );
}

const CALLOUT_STYLE: Record<
  Exclude<BlogCalloutKind, 'oferta'>,
  { box: string; icon: string; Icon: typeof Lightbulb }
> = {
  consejo: {
    box: 'border-emerald-600 bg-emerald-50 dark:border-emerald-500 dark:bg-emerald-950/40',
    icon: 'text-emerald-700 dark:text-emerald-300',
    Icon: Lightbulb,
  },
  aviso: {
    box: 'border-amber-500 bg-amber-50 dark:border-amber-400 dark:bg-amber-950/40',
    icon: 'text-amber-700 dark:text-amber-300',
    Icon: AlertTriangle,
  },
};

const CALLOUT_LABEL_KEY = {
  consejo: 'calloutTip',
  aviso: 'calloutWarning',
  oferta: 'calloutOffer',
} as const;

/** Recuadro destacado: consejo (verde), aviso (ámbar) u oferta (color de la marca). */
function BlogCallout({
  kind,
  text,
  theme,
  resolve,
  siteOrigin,
}: {
  kind: BlogCalloutKind;
  text: string;
  theme: PromoTheme;
  resolve: (href: string) => string;
  siteOrigin: string | null;
}) {
  const t = useTranslations('publicWeb.blog');
  const style = kind === 'oferta' ? null : CALLOUT_STYLE[kind];
  const Icon = style?.Icon ?? Tag;
  return (
    <aside
      role="note"
      className={`border-l-4 p-4 ${theme.radius === 'rounded-none' ? '' : 'rounded-r-lg'} ${
        style?.box ?? ''
      }`}
      style={
        style ? undefined : { borderColor: theme.accent, backgroundColor: softAccent(theme, 0.1) }
      }
    >
      <p
        className={`mb-2 flex items-center gap-2 text-sm font-semibold ${style?.icon ?? 'text-foreground'} ${
          theme.upper ? 'uppercase tracking-wide' : ''
        }`}
      >
        <Icon className="h-4 w-4" style={style ? undefined : { color: theme.accent }} aria-hidden />
        {t(CALLOUT_LABEL_KEY[kind])}
      </p>
      <MarkdownView content={text} resolveHref={resolve} siteOrigin={siteOrigin} />
    </aside>
  );
}
