import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import type { BlogHeading } from '@storageos/shared';

import { remarkHeadingIds } from '@/lib/blog/remark-heading-ids';

/**
 * Texto de una entrada del blog de TrasterOS: Markdown con estilos de lectura
 * (sin HTML crudo; react-markdown quita los esquemas peligrosos). Los enlaces
 * internos (`/…`) van por el router; los externos abren otra pestaña. Con
 * `headings`, los subtítulos llevan el `id` del índice («En este artículo»).
 */
export function ArticleMarkdown({
  content,
  headings,
}: {
  content: string;
  /** Subtítulos de este texto con su `id` (los mismos del índice de la entrada). */
  headings?: readonly BlogHeading[];
}) {
  return (
    <div className="space-y-5 text-base leading-relaxed text-foreground/85 md:text-[17px]">
      <ReactMarkdown
        remarkPlugins={
          headings && headings.length > 0 ? [remarkGfm, remarkHeadingIds(headings)] : [remarkGfm]
        }
        components={{
          // El título de la entrada es el único h1 de la página.
          h1: ({ children }) => (
            <h2 className="mt-10 text-2xl font-semibold tracking-tight text-foreground">
              {children}
            </h2>
          ),
          // `scroll-mt`: al saltar desde el índice, el subtítulo no queda bajo la cabecera fija.
          h2: ({ children, id }) => (
            <h2
              id={id}
              className="mt-10 scroll-mt-24 text-2xl font-semibold tracking-tight text-foreground"
            >
              {children}
            </h2>
          ),
          h3: ({ children, id }) => (
            <h3 id={id} className="mt-8 scroll-mt-24 text-lg font-semibold text-foreground">
              {children}
            </h3>
          ),
          ul: ({ children }) => <ul className="list-disc space-y-2 pl-6">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal space-y-2 pl-6">{children}</ol>,
          blockquote: ({ children }) => (
            <blockquote className="rounded-r-lg border-l-4 border-primary bg-primary/5 px-4 py-3 text-sm text-foreground/80">
              {children}
            </blockquote>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full border-collapse text-left text-sm">{children}</table>
            </div>
          ),
          thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
          tr: ({ children }) => <tr className="border-b last:border-b-0">{children}</tr>,
          th: ({ children }) => (
            <th className="px-3 py-2 font-semibold text-foreground">{children}</th>
          ),
          td: ({ children }) => <td className="px-3 py-2 align-top">{children}</td>,
          strong: ({ children }) => (
            <strong className="font-semibold text-foreground">{children}</strong>
          ),
          // Imagen del texto (de nuestro almacenamiento o https), sin optimizar, con
          // su pie si lo tiene (el título de `![alt](url "pie")`). Con <span> para
          // que sea válida dentro de <p>.
          img: ({ src, alt, title }) =>
            typeof src === 'string' && src ? (
              <span className="my-6 block">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={src}
                  alt={alt ?? ''}
                  loading="lazy"
                  decoding="async"
                  className="mx-auto h-auto max-w-full rounded-lg border"
                />
                {title ? (
                  <span className="mt-2 block text-center text-sm text-muted-foreground">
                    {title}
                  </span>
                ) : null}
              </span>
            ) : null,
          a: ({ href, children }) =>
            href?.startsWith('/') ? (
              <Link href={href} className="font-medium text-primary underline underline-offset-2">
                {children}
              </Link>
            ) : (
              <a
                href={href}
                className="font-medium text-primary underline underline-offset-2"
                // Un ancla de la propia entrada, un correo o un teléfono no abren pestaña.
                {...(href && /^(#|mailto:|tel:)/i.test(href)
                  ? {}
                  : { target: '_blank', rel: 'noopener noreferrer' })}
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
