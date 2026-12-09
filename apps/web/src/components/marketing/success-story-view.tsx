import {
  SUCCESS_STORY_BLOCK_LABELS,
  formatSuccessStoryMinutes,
  successStoryDataLabel,
  successStoryPath,
  successStoryTimeSaved,
  type PublicSuccessStoryDto,
  type SuccessStoryBlockDto,
} from '@storageos/shared';
import { ArrowRight, ExternalLink, MapPin, Warehouse } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';

import { ArticleMarkdown } from '@/components/marketing/article-markdown';
import { Breadcrumbs, JsonLd, breadcrumbLd } from '@/components/marketing/blocks';
import { SuccessStoryLeadForm } from '@/components/marketing/success-story-lead-form';
import { SuccessStoryCtaLink, SuccessStoryVisit } from '@/components/marketing/success-story-track';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import { Button } from '@/components/ui/button';
import { findMarketingPage, marketingPageHref } from '@/lib/marketing/pages';
import { ORGANIZATION_ID, SITE_URL, WEBSITE_ID } from '@/lib/marketing/site';
import { PLATFORM_SHARE_IMAGE_URL } from '@/lib/seo/share';

/** Ancla de un bloque en la página (índice y enlaces). */
export function blockAnchor(key: string): string {
  return `bloque-${key}`;
}

/** «120 trasteros» (null sin dato). */
export function unitsLabel(unitsCount: number | null): string | null {
  if (!unitsCount) return null;
  return `${unitsCount.toLocaleString('es-ES')} ${unitsCount === 1 ? 'trastero' : 'trasteros'}`;
}

/** Host de la web del cliente para el enlace («guardalobox.es»). */
function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * Página de un caso de éxito (también la vista previa del panel). Componente
 * de servidor: solo el formulario del final lleva JavaScript.
 */
export function SuccessStoryView({
  story,
  preview,
  core,
}: {
  story: PublicSuccessStoryDto;
  preview: boolean;
  /** Empresa y sitio (`platformCoreLd`): `publisher` apunta a ellos. */
  core: Record<string, unknown>[];
}) {
  const path = successStoryPath(story.slug);
  const url = `${SITE_URL}${path}`;
  const crumbs = [
    { name: 'Inicio', href: '/' },
    { name: 'Casos de éxito', href: '/casos-de-exito' },
    { name: story.name, href: path },
  ];
  const units = unitsLabel(story.unitsCount);
  const headline = `Cómo trabaja ${story.name} con TrasterOS`;
  const dataLabel = successStoryDataLabel(story.metricsAsOf);

  return (
    <>
      {preview && (
        <div className="border-b bg-amber-50 px-4 py-2 text-center text-sm text-amber-900">
          {story.previewState === 'published'
            ? 'Vista previa de un caso publicado.'
            : 'Vista previa: este caso aún no está publicado.'}{' '}
          Solo la ve quien tenga este enlace (caduca en 30 minutos) y Google no la indexa.
        </div>
      )}
      {!preview && <PlatformAttribution />}
      {!preview && <SuccessStoryVisit storySlug={story.slug} />}
      {!preview && (
        <JsonLd
          graph={[
            ...core,
            breadcrumbLd(crumbs),
            {
              // Un artículo sobre el cliente: sin reseñas ni puntuaciones.
              '@type': 'Article',
              '@id': `${url}#article`,
              mainEntityOfPage: url,
              headline,
              ...(story.seoDescription || story.summary
                ? { description: story.seoDescription || story.summary }
                : {}),
              image: [story.coverImageUrl ?? story.ogImageUrl ?? PLATFORM_SHARE_IMAGE_URL],
              datePublished: story.publishedAt,
              dateModified: story.updatedAt,
              inLanguage: 'es-ES',
              articleSection: 'Casos de éxito',
              author: { '@id': ORGANIZATION_ID },
              publisher: { '@id': ORGANIZATION_ID },
              isPartOf: { '@id': WEBSITE_ID },
              about: {
                '@type': 'Organization',
                name: story.name,
                ...(story.websiteUrl ? { url: story.websiteUrl } : {}),
              },
            },
          ]}
        />
      )}

      <article>
        <header className="container py-10 md:py-14">
          <Breadcrumbs items={crumbs} />
          <div className="mt-6 grid items-center gap-8 lg:grid-cols-[1fr_1.1fr]">
            <div>
              <p className="text-sm font-semibold uppercase tracking-wider text-primary">
                Caso de éxito
              </p>
              <div className="mt-3 flex items-center gap-4">
                {story.logoUrl && (
                  <div className="relative size-16 shrink-0 overflow-hidden rounded-xl border bg-white">
                    <Image
                      src={story.logoUrl}
                      alt={story.logoAlt}
                      fill
                      sizes="64px"
                      className="object-contain p-1.5"
                    />
                  </div>
                )}
                <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-5xl">
                  {story.name}
                </h1>
              </div>
              {(story.location || units) && (
                <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                  {story.location && (
                    <span className="inline-flex items-center gap-1.5">
                      <MapPin className="size-4" aria-hidden />
                      {story.location}
                    </span>
                  )}
                  {units && (
                    <span className="inline-flex items-center gap-1.5">
                      <Warehouse className="size-4" aria-hidden />
                      {units}
                    </span>
                  )}
                </p>
              )}
              {story.summary && (
                <p className="mt-5 text-pretty text-lg text-muted-foreground">{story.summary}</p>
              )}
              {story.websiteUrl && (
                <SuccessStoryCtaLink
                  storySlug={preview ? null : story.slug}
                  type="website"
                  href={story.websiteUrl}
                  className="mt-5 inline-flex items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline"
                >
                  Visitar su web ({hostOf(story.websiteUrl)})
                  <ExternalLink className="size-4" aria-hidden />
                </SuccessStoryCtaLink>
              )}
            </div>
            {story.coverImageUrl && (
              <div className="relative aspect-[4/3] w-full overflow-hidden rounded-2xl border bg-muted">
                <Image
                  src={story.coverImageUrl}
                  alt={story.coverImageAlt}
                  fill
                  priority
                  sizes="(min-width: 1024px) 50vw, 100vw"
                  className="object-cover"
                />
              </div>
            )}
          </div>

          {story.highlights.length > 0 && (
            <dl
              className={`mt-10 grid gap-4 ${story.highlights.length >= 4 ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3'}`}
            >
              {story.highlights.map((h) => (
                <div key={`${h.value}-${h.label}`} className="rounded-2xl border bg-card p-5">
                  <dt className="sr-only">{h.label}</dt>
                  <dd className="text-3xl font-semibold tracking-tight text-primary">{h.value}</dd>
                  <dd className="mt-1 text-sm text-muted-foreground">{h.label}</dd>
                </div>
              ))}
            </dl>
          )}
          {dataLabel && (
            <p className="mt-3 text-xs text-muted-foreground">
              Cifras calculadas con los datos del propio centro ({dataLabel}).
            </p>
          )}
        </header>

        <div className="container grid gap-10 pb-10 lg:grid-cols-[220px_1fr]">
          {story.blocks.length > 1 && (
            <nav aria-label="En este caso" className="lg:sticky lg:top-24 lg:self-start">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                En este caso
              </p>
              <ol className="mt-3 space-y-1.5 text-sm">
                {story.blocks.map((b) => (
                  <li key={b.key}>
                    <a
                      href={`#${blockAnchor(b.key)}`}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      {b.title || SUCCESS_STORY_BLOCK_LABELS[b.key]}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          )}
          <div className={`min-w-0 space-y-14 ${story.blocks.length > 1 ? '' : 'lg:col-span-2'}`}>
            {story.blocks.map((b) => (
              <StoryBlock key={b.key} block={b} dataLabel={dataLabel} />
            ))}
          </div>
        </div>
      </article>

      <section
        id="quiero-algo-asi"
        className="container scroll-mt-20 py-12"
        aria-labelledby="quiero-algo-asi-title"
      >
        <div className="mx-auto grid max-w-5xl gap-8 rounded-3xl border bg-card p-6 md:p-10 lg:grid-cols-[1fr_1.3fr]">
          <div>
            <h2
              id="quiero-algo-asi-title"
              className="text-2xl font-semibold tracking-tight md:text-3xl"
            >
              ¿Quieres algo así para tu centro?
            </h2>
            <p className="mt-3 text-muted-foreground">
              Cuéntanos cuántos trasteros tienes y cómo trabajas hoy. Te enseñamos cómo quedaría con
              TrasterOS, sin compromiso.
            </p>
          </div>
          <SuccessStoryLeadForm storySlug={preview ? null : story.slug} storyName={story.name} />
        </div>
      </section>
      <section className="container pb-20 pt-4">
        <div className="rounded-3xl bg-primary px-6 py-12 text-center text-primary-foreground md:px-12">
          <h2 className="text-2xl font-semibold tracking-tight md:text-3xl">
            Empieza a gestionar tus trasteros hoy
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-primary-foreground/85">
            Prueba 30 días gratis, sin tarjeta ni permanencia. Importa tus datos desde CSV o Excel.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Button asChild size="lg" variant="secondary">
              <SuccessStoryCtaLink
                storySlug={preview ? null : story.slug}
                type="trial"
                href="/register"
              >
                Prueba gratis
                <ArrowRight className="ml-2 size-4" aria-hidden />
              </SuccessStoryCtaLink>
            </Button>
            <Button
              asChild
              size="lg"
              variant="outline"
              className="border-primary-foreground/40 bg-transparent text-primary-foreground hover:bg-primary-foreground/10 hover:text-primary-foreground"
            >
              <SuccessStoryCtaLink
                storySlug={preview ? null : story.slug}
                type="demo"
                href="/#demo"
              >
                Pide una demo
              </SuccessStoryCtaLink>
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}

function StoryBlock({
  block,
  dataLabel,
}: {
  block: SuccessStoryBlockDto;
  /** «datos de diciembre de 2026» si el caso tiene cifras calculadas. */
  dataLabel: string | null;
}) {
  const feature = block.featureSlug ? findMarketingPage('feature', block.featureSlug) : null;
  const time = block.key === 'tiempo' ? successStoryTimeSaved(block.timeRows) : null;
  return (
    <section
      id={blockAnchor(block.key)}
      className="scroll-mt-24"
      aria-labelledby={`${blockAnchor(block.key)}-title`}
    >
      <p className="text-xs font-semibold uppercase tracking-wider text-primary">
        {SUCCESS_STORY_BLOCK_LABELS[block.key]}
      </p>
      <h2
        id={`${blockAnchor(block.key)}-title`}
        className="mt-2 text-balance text-2xl font-semibold tracking-tight md:text-3xl"
      >
        {block.title}
      </h2>
      <div className="mt-6 grid gap-6 md:grid-cols-3">
        <StoryPart title="El reto" text={block.challenge} />
        <StoryPart title="Cómo lo resuelve TrasterOS" text={block.solution} />
        <StoryPart title="Resultado" text={block.result} highlight />
      </div>

      {block.metric && (
        <div className="mt-6 inline-flex items-baseline gap-3 rounded-2xl border bg-primary/5 px-5 py-4">
          <span className="text-3xl font-semibold tracking-tight text-primary">
            {block.metric.value}
          </span>
          <span className="text-sm text-muted-foreground">
            {block.metric.label}
            {block.metric.source && dataLabel ? (
              <span className="block text-xs">Con los datos del centro ({dataLabel})</span>
            ) : null}
          </span>
        </div>
      )}

      {time && block.timeRows.length > 0 && (
        <div className="mt-6 overflow-x-auto rounded-2xl border">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">Tiempo de gestión al mes, antes y con TrasterOS</caption>
            <thead className="bg-muted/60">
              <tr>
                <th scope="col" className="px-4 py-3 font-semibold">
                  Tarea
                </th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">
                  Antes, al mes
                </th>
                <th scope="col" className="px-4 py-3 text-right font-semibold">
                  Con TrasterOS
                </th>
              </tr>
            </thead>
            <tbody>
              {block.timeRows.map((r) => (
                <tr key={r.task} className="border-t">
                  <th scope="row" className="px-4 py-3 font-normal">
                    {r.task}
                  </th>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatSuccessStoryMinutes(r.beforeMinutes)}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatSuccessStoryMinutes(r.nowMinutes)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t bg-primary/5 font-semibold">
                <th scope="row" className="px-4 py-3">
                  Horas ahorradas al mes
                </th>
                <td className="px-4 py-3 text-right text-primary tabular-nums" colSpan={2}>
                  {time.savedHours.toLocaleString('es-ES')} h
                </td>
              </tr>
            </tfoot>
          </table>
          <p className="border-t px-4 py-2 text-xs text-muted-foreground">
            Estimación del cliente.
          </p>
        </div>
      )}

      {block.images.length > 0 && (
        <div className={`mt-6 grid gap-4 ${block.images.length === 1 ? '' : 'sm:grid-cols-2'}`}>
          {block.images.map((img) => (
            <figure key={img.key} className="overflow-hidden rounded-2xl border bg-card">
              <div className="relative aspect-[16/10] w-full bg-muted">
                <Image
                  src={img.url}
                  alt={img.alt}
                  fill
                  sizes={
                    block.images.length === 1
                      ? '(min-width: 1024px) 900px, 100vw'
                      : '(min-width: 1024px) 450px, (min-width: 640px) 50vw, 100vw'
                  }
                  className="object-contain"
                />
              </div>
              {img.caption && (
                <figcaption className="border-t px-4 py-2 text-sm text-muted-foreground">
                  {img.caption}
                </figcaption>
              )}
            </figure>
          ))}
        </div>
      )}

      {feature && (
        <Link
          href={marketingPageHref(feature)}
          className="mt-6 inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          Cómo funciona: {feature.navTitle}
          <ArrowRight className="size-4" aria-hidden />
        </Link>
      )}
    </section>
  );
}

function StoryPart({
  title,
  text,
  highlight = false,
}: {
  title: string;
  text: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl border p-5 ${highlight ? 'border-primary/30 bg-primary/5' : 'bg-card'}`}
    >
      <h3 className="text-sm font-semibold uppercase tracking-wider text-foreground/70">{title}</h3>
      <div className="mt-3">
        <ArticleMarkdown content={text} />
      </div>
    </div>
  );
}
