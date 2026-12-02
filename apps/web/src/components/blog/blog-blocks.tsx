'use client';

import {
  type BlogCalloutKind,
  type BlogComparisonColumn,
  type BlogFaqItem,
  type BlogHeading,
} from '@storageos/shared';
import { AlertTriangle, ChevronDown, Lightbulb, ListOrdered, Tag } from 'lucide-react';

import type { ReactNode } from 'react';

/**
 * Bloques de las entradas del blog que comparten el blog de los negocios y el
 * de trasteros.pro: índice, vídeo, preguntas frecuentes, recuadro destacado y
 * comparativa. Cada blog les pasa su estilo (`theme`), sus textos (`labels`) y
 * cómo pinta el Markdown de dentro (`renderMarkdown`).
 */

/** Lo que cambia de aspecto entre webs: color de acento (`#rrggbb`), esquinas y mayúsculas. */
export interface BlogBlockTheme {
  accent: string;
  radius: string;
  upper: boolean;
}

export interface BlogBlockLabels {
  tocTitle: string;
  videoTitle: (provider: string) => string;
  calloutTip: string;
  calloutWarning: string;
  calloutOffer: string;
}

/** Textos en español (el blog de trasteros.pro y la vista previa de los paneles). */
export const BLOG_BLOCK_LABELS_ES: BlogBlockLabels = {
  tocTitle: 'En este artículo',
  videoTitle: (provider) => `Vídeo de ${provider}`,
  calloutTip: 'Consejo',
  calloutWarning: 'Aviso',
  calloutOffer: 'Oferta',
};

/** Tono suave del color de acento (`#rrggbb`) para fondos. */
export function softBlogAccent(accent: string, alpha = 0.12): string {
  const a = Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0');
  return /^#[0-9a-f]{6}$/i.test(accent) ? `${accent}${a}` : 'rgba(0,0,0,0.06)';
}

/**
 * «En este artículo»: enlaces a los subtítulos. En el móvil va plegado (un
 * desplegable); en pantallas grandes, abierto.
 */
export function BlogToc({
  headings,
  theme,
  labels,
}: {
  headings: BlogHeading[];
  theme: BlogBlockTheme;
  labels: BlogBlockLabels;
}) {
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
      {labels.tocTitle}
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
        <nav aria-label={labels.tocTitle}>{list}</nav>
      </details>
      <nav aria-label={labels.tocTitle} className={`hidden md:block ${box}`}>
        {title}
        {list}
      </nav>
    </>
  );
}

/** Vídeo de YouTube o Vimeo (la dirección ya pasó por `toEmbedVideoUrl`). */
export function BlogVideo({
  embedUrl,
  theme,
  labels,
}: {
  embedUrl: string;
  theme: BlogBlockTheme;
  labels: BlogBlockLabels;
}) {
  const provider = embedUrl.includes('vimeo.com') ? 'Vimeo' : 'YouTube';
  return (
    <div className={`relative aspect-video w-full overflow-hidden bg-muted ${theme.radius}`}>
      <iframe
        src={embedUrl}
        title={labels.videoTitle(provider)}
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
export function BlogFaq({
  items,
  theme,
  renderMarkdown,
}: {
  items: BlogFaqItem[];
  theme: BlogBlockTheme;
  renderMarkdown: (text: string) => ReactNode;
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
          <div className="px-4 pb-4">{renderMarkdown(item.answer)}</div>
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

/** Recuadro destacado: consejo (verde), aviso (ámbar) u oferta (color de la marca). */
export function BlogCallout({
  kind,
  text,
  theme,
  labels,
  renderMarkdown,
}: {
  kind: BlogCalloutKind;
  text: string;
  theme: BlogBlockTheme;
  labels: BlogBlockLabels;
  renderMarkdown: (text: string) => ReactNode;
}) {
  const style = kind === 'oferta' ? null : CALLOUT_STYLE[kind];
  const Icon = style?.Icon ?? Tag;
  const label =
    kind === 'consejo'
      ? labels.calloutTip
      : kind === 'aviso'
        ? labels.calloutWarning
        : labels.calloutOffer;
  return (
    <aside
      role="note"
      className={`border-l-4 p-4 ${theme.radius === 'rounded-none' ? '' : 'rounded-r-lg'} ${
        style?.box ?? ''
      }`}
      style={
        style
          ? undefined
          : { borderColor: theme.accent, backgroundColor: softBlogAccent(theme.accent, 0.1) }
      }
    >
      <p
        className={`mb-2 flex items-center gap-2 text-sm font-semibold ${style?.icon ?? 'text-foreground'} ${
          theme.upper ? 'uppercase tracking-wide' : ''
        }`}
      >
        <Icon className="h-4 w-4" style={style ? undefined : { color: theme.accent }} aria-hidden />
        {label}
      </p>
      {renderMarkdown(text)}
    </aside>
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
export function BlogComparison({ columns }: { columns: BlogComparisonColumn[] }) {
  return (
    <div
      className={`grid gap-px overflow-hidden rounded-md border bg-border ${
        COMPARISON_GRID[columns.length] ?? 'grid-cols-2'
      }`}
    >
      {columns.map((c, i) => (
        <div key={i} className="flex flex-col bg-background">
          {c.imageUrl ? (
            // Imágenes subidas o de fuera (https): sin optimizar con next/image.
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
