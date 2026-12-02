'use client';

import { blogHeadingSlug, blogPlainText, type BlogHeading } from '@storageos/shared';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Lo mínimo del árbol de Markdown (mdast) que hace falta para dar `id` a los subtítulos. */
interface MdNode {
  type: string;
  depth?: number;
  value?: string;
  alt?: string;
  children?: MdNode[];
  data?: { hProperties?: Record<string, unknown> };
}

function nodeText(node: MdNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image') return node.alt ?? '';
  return (node.children ?? []).map(nodeText).join('');
}

/**
 * Da a cada subtítulo `##`/`###` (de primer nivel, como los cuenta
 * `blogHeadings`) el `id` que le toca, buscándolo por su texto en orden: así un
 * subtítulo que el índice no conozca no descoloca los demás.
 */
function remarkHeadingIds(headings: readonly BlogHeading[]) {
  return () => (tree: MdNode) => {
    let next = 0;
    for (const node of tree.children ?? []) {
      if (node.type !== 'heading' || (node.depth !== 2 && node.depth !== 3)) continue;
      const base = blogHeadingSlug(blogPlainText(nodeText(node)));
      for (let k = next; k < headings.length; k++) {
        if (headings[k]!.base !== base) continue;
        node.data = {
          ...node.data,
          hProperties: { ...node.data?.hProperties, id: headings[k]!.id },
        };
        next = k + 1;
        break;
      }
    }
  };
}

/**
 * Renderiza Markdown con estilos legibles (sin plugin `typography`). Con
 * `resolveHref`, los enlaces `web:…` del blog pasan a la dirección real de la
 * web del tenant (el resto de esquemas peligrosos los quita react-markdown).
 * Con `remark-gfm` entiende también tablas (`| a | b |`), tachado y listas de tareas.
 */
export function MarkdownView({
  content,
  resolveHref,
  siteOrigin,
  headings,
}: {
  content: string;
  resolveHref?: (href: string) => string;
  /** Origen de la propia web (dominio propio): sus enlaces no abren otra pestaña. */
  siteOrigin?: string | null;
  /** Subtítulos de este texto con su `id` (índice de las entradas del blog). */
  headings?: readonly BlogHeading[];
}) {
  return (
    <div className="space-y-4 text-sm leading-relaxed text-foreground/80">
      <ReactMarkdown
        remarkPlugins={
          headings && headings.length > 0 ? [remarkGfm, remarkHeadingIds(headings)] : [remarkGfm]
        }
        urlTransform={(url) =>
          url.startsWith('web:') ? (resolveHref ? resolveHref(url) : '#') : defaultUrlTransform(url)
        }
        components={{
          h1: ({ children }) => (
            <h1 className="mt-8 text-2xl font-semibold tracking-tight text-foreground first:mt-0">
              {children}
            </h1>
          ),
          // `scroll-mt`: al saltar desde el índice, el subtítulo no queda bajo la cabecera fija.
          h2: ({ children, id }) => (
            <h2
              id={id}
              className="mt-8 scroll-mt-24 text-lg font-semibold tracking-tight text-foreground"
            >
              {children}
            </h2>
          ),
          h3: ({ children, id }) => (
            <h3 id={id} className="mt-6 scroll-mt-24 text-base font-semibold text-foreground">
              {children}
            </h3>
          ),
          p: ({ children }) => <p>{children}</p>,
          ul: ({ children }) => <ul className="list-disc space-y-1.5 pl-5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal space-y-1.5 pl-5">{children}</ol>,
          li: ({ children }) => <li>{children}</li>,
          // En el móvil la tabla se desplaza en horizontal sin romper la página.
          table: ({ children }) => (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full border-collapse text-left text-sm">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
          tr: ({ children }) => <tr className="border-b last:border-b-0">{children}</tr>,
          th: ({ children, style }) => (
            <th className="px-3 py-2 font-semibold text-foreground" style={style}>
              {children}
            </th>
          ),
          td: ({ children, style }) => (
            <td className="px-3 py-2 align-top" style={style}>
              {children}
            </td>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-foreground">{children}</strong>
          ),
          em: ({ children }) => <em className="italic">{children}</em>,
          blockquote: ({ children }) => (
            <blockquote className="space-y-2 border-l-4 border-border pl-4 italic text-foreground/70">
              {children}
            </blockquote>
          ),
          // Imagen del texto: ancho completo como mucho, perezosa y con su pie si lo tiene
          // (el título de `![alt](url "pie")`). Con <span> para que sea válido dentro de <p>.
          img: ({ src, alt, title }) =>
            typeof src === 'string' && src ? (
              <span className="my-6 block">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={src}
                  alt={alt ?? ''}
                  loading="lazy"
                  decoding="async"
                  className="mx-auto h-auto max-w-full rounded-lg"
                />
                {title ? (
                  <span className="mt-2 block text-center text-xs text-muted-foreground">
                    {title}
                  </span>
                ) : null}
              </span>
            ) : null,
          a: ({ href, children }) => (
            <a
              href={href}
              className="underline hover:text-foreground"
              {...(href?.startsWith('http') && !(siteOrigin && href.startsWith(siteOrigin))
                ? { target: '_blank', rel: 'noopener noreferrer' }
                : {})}
            >
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
