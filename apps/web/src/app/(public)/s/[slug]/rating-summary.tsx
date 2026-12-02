'use client';

import { Star } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import type { PublicAggregateRatingDto } from '@storageos/shared';

import { cn } from '@/lib/utils';

/**
 * Nota media visible de la web del negocio (SEO web, funcionalidad 5): «4,7 de 5
 * · 23 valoraciones» con sus estrellas y, si tiene ficha en Google, el enlace a
 * sus reseñas. La nota es la del API (`aggregateRating`): todas las valoraciones
 * con estrellas y con permiso de publicación, con 5 como mínimo. Sin nota, solo
 * el enlace a Google; sin nada, no pinta nada. Nunca inventa estrellas.
 *
 * Es la única nota que lleva el JSON-LD (`aggregateRating`): va donde se ve.
 */
export function RatingSummary({
  rating,
  googleReviewUrl,
  className,
  align = 'center',
  tone = 'default',
  starClassName,
  linkClassName,
}: {
  rating: PublicAggregateRatingDto | null | undefined;
  googleReviewUrl: string | null | undefined;
  className?: string;
  align?: 'center' | 'start';
  /** Sobre fondo oscuro (cabeceras y bandas de color de algunas plantillas). */
  tone?: 'default' | 'onDark';
  starClassName?: string;
  linkClassName?: string;
}) {
  const t = useTranslations('publicWeb.common');
  const locale = useLocale();
  if (!rating && !googleReviewUrl) return null;
  const muted = tone === 'onDark' ? 'text-white/80' : 'text-muted-foreground';
  const strong = tone === 'onDark' ? 'text-white' : 'text-foreground';
  const value = rating
    ? rating.ratingValue.toLocaleString(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      })
    : '';
  const filled = rating ? Math.round(rating.ratingValue) : 0;
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 text-sm',
        align === 'center' ? 'justify-center text-center' : 'justify-start',
        className,
      )}
      data-rating-summary=""
    >
      {rating && (
        <p
          className={cn('inline-flex flex-wrap items-center gap-x-2 gap-y-1', muted)}
          aria-label={t('ratingLabel', { value, count: rating.ratingCount })}
        >
          <span className="inline-flex items-center gap-0.5" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((i) => (
              <Star
                key={i}
                className={cn(
                  'h-4 w-4',
                  i < filled ? 'fill-current text-amber-500' : 'text-amber-500/40',
                  starClassName,
                )}
              />
            ))}
          </span>
          <span aria-hidden="true">
            <strong className={cn('font-semibold', strong)}>{t('ratingValue', { value })}</strong>
            {' · '}
            {t('ratingCount', { count: rating.ratingCount })}
          </span>
        </p>
      )}
      {googleReviewUrl && (
        <a
          href={googleReviewUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(
            'inline-flex items-center gap-1.5 underline-offset-4 hover:underline',
            muted,
            linkClassName,
          )}
        >
          {!rating && <Star className="h-4 w-4 fill-current text-amber-500" aria-hidden="true" />}
          {rating ? t('ratingGoogle') : t('googleReviews')}
        </a>
      )}
    </div>
  );
}
