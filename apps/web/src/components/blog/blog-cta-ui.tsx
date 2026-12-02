'use client';

import { Check, Copy, Tag } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { softBlogAccent, type BlogBlockTheme } from './blog-blocks';

/**
 * Piezas de las llamadas a la acción del blog que comparten el blog de los
 * negocios y el de trasteros.pro: el recuadro, la tarjeta con su botón, el
 * cupón con «Copiar» y cuándo enseñar la barra fija del móvil. Los destinos,
 * los textos y la medición los pone cada blog.
 */

/** Estilo de las llamadas a la acción: el de los bloques más la forma de los botones. */
export interface BlogCtaTheme extends BlogBlockTheme {
  button: string;
}

export const blogCtaButtonClass = (theme: BlogCtaTheme) =>
  `inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:opacity-90 ${theme.button} ${theme.upper ? 'uppercase tracking-wide' : ''}`;

export const blogCtaOutlineButtonClass = (theme: BlogCtaTheme) =>
  `inline-flex items-center justify-center gap-2 border px-5 py-3 text-sm font-semibold transition-colors hover:bg-muted/50 ${theme.button}`;

/** Recuadro de una llamada a la acción, con el borde y un fondo suave del color de acento. */
export function BlogCtaBox({ theme, children }: { theme: BlogCtaTheme; children: ReactNode }) {
  return (
    <div
      className={`border p-5 sm:p-6 ${theme.radius}`}
      style={{ borderColor: theme.accent, backgroundColor: softBlogAccent(theme.accent, 0.06) }}
    >
      {children}
    </div>
  );
}

/** Tarjeta: título, frase, lo que añada cada blog (precio «desde»…) y su botón. */
export function BlogCtaCardView({
  theme,
  title,
  text,
  extra,
  action,
}: {
  theme: BlogCtaTheme;
  title: string;
  text: string | null;
  extra?: ReactNode;
  action: ReactNode;
}) {
  return (
    <BlogCtaBox theme={theme}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p
            className={`text-lg font-semibold text-foreground ${theme.upper ? 'uppercase tracking-wide' : ''}`}
          >
            {title}
          </p>
          {text && <p className="mt-1 text-sm text-foreground/80">{text}</p>}
          {extra}
        </div>
        {action}
      </div>
    </BlogCtaBox>
  );
}

/** Cupón: el código con «Copiar» y, al lado, lo que permita hacer cada blog. */
export function BlogCouponView({
  theme,
  code,
  title,
  copyLabel,
  copiedLabel,
  note,
  action,
  onCopy,
}: {
  theme: BlogCtaTheme;
  code: string;
  title: string;
  copyLabel: string;
  copiedLabel: string;
  note?: ReactNode;
  action?: ReactNode;
  onCopy?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* sin portapapeles: el código se ve igualmente */
    }
    onCopy?.();
  }
  return (
    <BlogCtaBox theme={theme}>
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Tag className="h-4 w-4" style={{ color: theme.accent }} aria-hidden />
            {title}
          </p>
          <p className="mt-2 flex flex-wrap items-center gap-2">
            <code
              className={`border border-dashed px-3 py-1.5 font-mono text-base font-bold tracking-wider ${theme.button}`}
              style={{ borderColor: theme.accent }}
            >
              {code}
            </code>
            <button
              type="button"
              onClick={() => void copy()}
              className="inline-flex items-center gap-1 text-sm font-medium underline-offset-2 hover:underline"
              aria-live="polite"
            >
              {copied ? (
                <Check className="h-4 w-4" aria-hidden />
              ) : (
                <Copy className="h-4 w-4" aria-hidden />
              )}
              {copied ? copiedLabel : copyLabel}
            </button>
          </p>
          {note}
        </div>
        {action}
      </div>
    </BlogCtaBox>
  );
}

/**
 * ¿Se enseña la barra fija del móvil? Al pasar el 30 % de la entrada
 * (`articleId`) y hasta llegar al final (no tapa lo último).
 */
export function useBlogMobileBarVisible(articleId: string): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const onScroll = () => {
      const el = document.getElementById(articleId);
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const read = (window.innerHeight - rect.top) / Math.max(1, rect.height);
      setVisible(read > 0.3 && rect.bottom > window.innerHeight * 0.95);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [articleId]);
  return visible;
}

/** Barra fija abajo en el móvil (aparece y desaparece con `show`). */
export function BlogMobileBarShell({ show, children }: { show: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden={!show}
      className={`fixed inset-x-0 bottom-0 z-40 border-t bg-background/95 p-3 pb-[calc(0.75rem_+_env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(0,0,0,0.08)] backdrop-blur transition-transform duration-200 md:hidden ${
        show ? 'translate-y-0' : 'pointer-events-none translate-y-full'
      }`}
    >
      <div className="flex gap-2">{children}</div>
    </div>
  );
}
