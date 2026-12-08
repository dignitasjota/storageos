import { successStoryPath } from '@storageos/shared';
import { ArrowRight, MapPin } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import type { Metadata } from 'next';

import {
  Breadcrumbs,
  CtaBand,
  DemoSection,
  JsonLd,
  breadcrumbLd,
} from '@/components/marketing/blocks';
import { unitsLabel } from '@/components/marketing/success-story-view';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import { SITE_URL, WEBSITE_ID } from '@/lib/marketing/site';
import { fetchSuccessStories } from '@/lib/marketing/success-stories';
import { shareMetadata } from '@/lib/seo/share';

const TITLE = 'Casos de éxito: centros de trasteros que trabajan con TrasterOS';
const DESCRIPTION =
  'Cómo gestionan sus centros de trasteros con TrasterOS: reservas online, contratos, facturas, cobros, accesos y ocupación.';

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: '/casos-de-exito' },
  ...shareMetadata({ path: '/casos-de-exito', title: TITLE, description: DESCRIPTION }),
};

const CRUMBS = [
  { name: 'Inicio', href: '/' },
  { name: 'Casos de éxito', href: '/casos-de-exito' },
];

export default async function SuccessStoriesPage() {
  // Si el API no responde, error (5xx): Next sigue sirviendo la última copia buena.
  const [stories, core] = await Promise.all([fetchSuccessStories(), platformCoreLd()]);
  // Sin casos publicados no hay página (ni una página vacía que Google indexe).
  if (stories.length === 0) notFound();
  const url = `${SITE_URL}/casos-de-exito`;
  return (
    <>
      <PlatformAttribution />
      <JsonLd
        graph={[
          ...core,
          breadcrumbLd(CRUMBS),
          {
            '@type': 'CollectionPage',
            '@id': `${url}#webpage`,
            url,
            name: TITLE,
            description: DESCRIPTION,
            inLanguage: 'es-ES',
            isPartOf: { '@id': WEBSITE_ID },
            hasPart: stories.map((s) => ({
              '@type': 'Article',
              '@id': `${SITE_URL}${successStoryPath(s.slug)}#article`,
              headline: `Cómo trabaja ${s.name} con TrasterOS`,
              url: `${SITE_URL}${successStoryPath(s.slug)}`,
            })),
          },
        ]}
      />
      <section className="container py-12 md:py-16">
        <Breadcrumbs items={CRUMBS} />
        <div className="mx-auto mt-6 max-w-3xl text-center">
          <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-5xl">
            Casos de éxito
          </h1>
          <p className="mt-4 text-pretty text-lg text-muted-foreground">
            Centros de trasteros que gestionan sus reservas, contratos, cobros y accesos con
            TrasterOS, contados bloque a bloque.
          </p>
        </div>

        <div
          className={`mx-auto mt-12 grid gap-6 ${stories.length === 1 ? 'max-w-2xl' : 'md:grid-cols-2 lg:grid-cols-3'}`}
        >
          {stories.map((s) => {
            const units = unitsLabel(s.unitsCount);
            return (
              <Link
                key={s.slug}
                href={successStoryPath(s.slug)}
                className="group flex flex-col overflow-hidden rounded-2xl border bg-card transition-colors hover:border-primary"
              >
                <div className="relative aspect-[16/9] w-full bg-muted">
                  {s.coverImageUrl ? (
                    <Image
                      src={s.coverImageUrl}
                      alt={s.coverImageAlt}
                      fill
                      sizes="(min-width: 1024px) 33vw, (min-width: 768px) 50vw, 100vw"
                      className="object-cover"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center bg-primary/10 text-2xl font-semibold text-primary">
                      {s.name}
                    </div>
                  )}
                </div>
                <div className="flex flex-1 flex-col p-5">
                  <div className="flex items-center gap-3">
                    {s.logoUrl && (
                      <div className="relative size-10 shrink-0 overflow-hidden rounded-lg border bg-white">
                        <Image
                          src={s.logoUrl}
                          alt={s.logoAlt}
                          fill
                          sizes="40px"
                          className="object-contain p-1"
                        />
                      </div>
                    )}
                    <h2 className="text-lg font-semibold leading-snug group-hover:text-primary">
                      {s.name}
                    </h2>
                  </div>
                  {(s.location || units) && (
                    <p className="mt-2 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                      <MapPin className="size-4" aria-hidden />
                      {[s.location, units].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  {s.summary && (
                    <p className="mt-3 line-clamp-3 text-sm text-muted-foreground">{s.summary}</p>
                  )}
                  {s.highlights.length > 0 && (
                    <dl className="mt-4 grid grid-cols-3 gap-2">
                      {s.highlights.slice(0, 3).map((h) => (
                        <div key={`${h.value}-${h.label}`} className="rounded-lg bg-muted/60 p-2">
                          <dt className="sr-only">{h.label}</dt>
                          <dd className="text-lg font-semibold text-primary">{h.value}</dd>
                          <dd className="text-xs leading-tight text-muted-foreground">{h.label}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <span className="mt-auto inline-flex items-center gap-1 pt-5 text-sm font-medium text-primary">
                    Ver el caso
                    <ArrowRight className="size-4" aria-hidden />
                  </span>
                </div>
              </Link>
            );
          })}
        </div>
      </section>
      <DemoSection place="casos" />
      <CtaBand />
    </>
  );
}
