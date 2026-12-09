import {
  successStoryDataLabel,
  successStoryPath,
  type PublicSuccessStoryFeatureUseDto,
  type PublicSuccessStorySummaryDto,
} from '@storageos/shared';
import { ArrowRight, MapPin, Quote } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';

import { blockAnchor, unitsLabel } from '@/components/marketing/success-story-view';

/**
 * Franja de la portada de trasteros.pro con el caso destacado (panel admin →
 * Casos de éxito → «Destacar en la portada»). Sin caso destacado y publicado,
 * no se pinta.
 */
export function SuccessStoryHomeStrip({ story }: { story: PublicSuccessStorySummaryDto | null }) {
  if (!story) return null;
  const units = unitsLabel(story.unitsCount);
  const dataLabel = successStoryDataLabel(story.metricsAsOf);
  const highlights = story.highlights.slice(0, 3);
  return (
    <section className="container pb-16" aria-labelledby="home-story-title">
      <div className="grid overflow-hidden rounded-3xl border bg-card md:grid-cols-[1fr_1.15fr]">
        {story.coverImageUrl ? (
          <div className="relative aspect-[16/10] w-full bg-muted md:aspect-auto md:min-h-[320px]">
            <Image
              src={story.coverImageUrl}
              alt={story.coverImageAlt}
              fill
              sizes="(min-width: 768px) 45vw, 100vw"
              className="object-cover"
            />
          </div>
        ) : (
          <div className="hidden items-center justify-center bg-primary/5 md:flex">
            {story.logoUrl ? (
              <div className="relative size-40">
                <Image
                  src={story.logoUrl}
                  alt={story.logoAlt}
                  fill
                  sizes="160px"
                  className="object-contain"
                />
              </div>
            ) : (
              <Quote className="size-16 text-primary/30" aria-hidden />
            )}
          </div>
        )}
        <div className="flex flex-col p-6 md:p-10">
          <p className="text-sm font-semibold uppercase tracking-wider text-primary">
            Caso de éxito
          </p>
          <h2
            id="home-story-title"
            className="mt-2 text-balance text-2xl font-semibold tracking-tight md:text-3xl"
          >
            Cómo trabaja {story.name} con TrasterOS
          </h2>
          {(story.location || units) && (
            <p className="mt-2 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
              <MapPin className="size-4" aria-hidden />
              {[story.location, units].filter(Boolean).join(' · ')}
            </p>
          )}
          {story.summary && (
            <p className="mt-4 text-pretty text-muted-foreground">{story.summary}</p>
          )}
          {highlights.length > 0 && (
            <dl className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {highlights.map((h) => (
                <div key={`${h.value}-${h.label}`} className="rounded-xl bg-muted/60 p-3">
                  <dt className="sr-only">{h.label}</dt>
                  <dd className="text-2xl font-semibold tracking-tight text-primary">{h.value}</dd>
                  <dd className="mt-0.5 text-xs leading-tight text-muted-foreground">{h.label}</dd>
                </div>
              ))}
            </dl>
          )}
          {dataLabel && highlights.some((h) => h.source) && (
            <p className="mt-2 text-xs text-muted-foreground">
              Cifras con los datos del centro ({dataLabel}).
            </p>
          )}
          <div className="mt-auto flex flex-wrap items-center gap-4 pt-6">
            <Link
              href={successStoryPath(story.slug)}
              className="inline-flex items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
            >
              Ver el caso completo
              <ArrowRight className="size-4" aria-hidden />
            </Link>
            <Link
              href="/casos-de-exito"
              className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Todos los casos de éxito
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * Recuadro «Así lo usa…» de una página de funcionalidad: el caso publicado cuyo
 * bloque la enlaza, con una frase del bloque y el enlace a él.
 */
export function SuccessStoryFeatureBox({ uses }: { uses: PublicSuccessStoryFeatureUseDto[] }) {
  const use = uses[0];
  if (!use) return null;
  return (
    <section className="container pb-8" aria-labelledby="feature-story-title">
      <div className="flex flex-col gap-5 rounded-2xl border border-primary/30 bg-primary/5 p-6 sm:flex-row sm:items-center md:p-8">
        {use.logoUrl && (
          <div className="relative size-16 shrink-0 overflow-hidden rounded-xl border bg-white">
            <Image
              src={use.logoUrl}
              alt={use.logoAlt}
              fill
              sizes="64px"
              className="object-contain p-1.5"
            />
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-primary">
            Caso de éxito
          </p>
          <h2 id="feature-story-title" className="mt-1 text-xl font-semibold tracking-tight">
            Así lo usa {use.storyName}
          </h2>
          {use.excerpt && <p className="mt-2 text-muted-foreground">{use.excerpt}</p>}
        </div>
        <Link
          href={`${successStoryPath(use.storySlug)}#${blockAnchor(use.blockKey)}`}
          className="inline-flex shrink-0 items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
        >
          Leer cómo lo hace
          <ArrowRight className="size-4" aria-hidden />
        </Link>
      </div>
    </section>
  );
}
