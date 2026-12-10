import {
  DEFAULT_PLATFORM_BLOG_SETTINGS,
  blogCategorySlug,
  blogFaqItems,
  blogPlainText,
  blogUpdatedDate,
} from '@storageos/shared';
import Image from 'next/image';
import Link from 'next/link';
import { notFound, permanentRedirect, redirect } from 'next/navigation';

import type { PublicPlatformBlogPostDto } from '@storageos/shared';
import type { Metadata } from 'next';

import {
  Breadcrumbs,
  CtaBand,
  DemoSection,
  JsonLd,
  breadcrumbLd,
} from '@/components/marketing/blocks';
import {
  PLATFORM_BLOG,
  PlatformBlogContent,
  type PlatformBlogPlans,
} from '@/components/marketing/platform-blog-content';
import { PlatformBlogMobileBar } from '@/components/marketing/platform-blog-mobile-bar';
import { loadPricingViews } from '@/components/marketing/pricing';
import { PlatformAttribution } from '@/components/public/platform-attribution';
import {
  fetchPlatformBlogPost,
  fetchPlatformBlogPreview,
  fetchPlatformBlogRedirect,
  formatBlogDate,
} from '@/lib/marketing/blog';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import { ORGANIZATION_ID, SITE_URL } from '@/lib/marketing/site';
import { PLATFORM_SHARE_IMAGE, PLATFORM_SHARE_IMAGE_URL, shareTwitter } from '@/lib/seo/share';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Token de la vista previa (`?preview=`), si lo hay. */
async function previewToken(searchParams: SearchParams): Promise<string | undefined> {
  const v = (await searchParams).preview;
  const token = Array.isArray(v) ? v[0] : v;
  return token?.trim() || undefined;
}

/** La respuesta sin la sintaxis de Markdown, para los datos estructurados. */
function faqAnswerText(answer: string): string {
  return answer
    .split('\n')
    .map((l) => blogPlainText(l.trimStart().replace(/^([-*+]|\d+\.|>|#{1,6})\s+/, '')))
    .filter(Boolean)
    .join(' ');
}

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: SearchParams;
}): Promise<Metadata> {
  const token = await previewToken(searchParams);
  if (token) {
    // Vista previa de un borrador: nunca se indexa ni se sigue.
    const draft = await fetchPlatformBlogPreview(token);
    return {
      title: { absolute: `Vista previa: ${draft?.title ?? 'no disponible'} | TrasterOS` },
      robots: { index: false, follow: false },
    };
  }
  const post = await fetchPlatformBlogPost((await params).slug);
  // El mismo título que la 404 de la plataforma (`app/not-found.tsx`): con otro,
  // la pestaña cambiaba de nombre al cargar la página.
  if (!post) {
    return { title: { absolute: 'Página no encontrada · TrasterOS' }, robots: { index: false } };
  }
  const title = post.seoTitle || `${post.title} | TrasterOS`;
  const description = post.seoDescription || post.excerpt || undefined;
  const url = `${SITE_URL}/blog/${post.slug}`;
  return {
    title: { absolute: title },
    ...(description ? { description } : {}),
    alternates: { canonical: `/blog/${post.slug}` },
    openGraph: {
      type: 'article',
      url,
      title,
      ...(description ? { description } : {}),
      siteName: 'TrasterOS',
      locale: 'es_ES',
      publishedTime: post.publishedAt,
      modifiedTime: post.updatedAt,
      images: [
        post.coverImageUrl
          ? { url: post.coverImageUrl, alt: post.coverImageAlt }
          : { url: PLATFORM_SHARE_IMAGE, alt: 'TrasterOS' },
      ],
    },
    twitter: shareTwitter({
      title,
      ...(description ? { description } : {}),
      ...(post.coverImageUrl ? { image: post.coverImageUrl } : {}),
    }),
  };
}

export default async function PlatformBlogPostPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: SearchParams;
}) {
  const { slug } = await params;
  const token = await previewToken(searchParams);
  if (token) {
    const draft = await fetchPlatformBlogPreview(token);
    if (draft) return <PostView post={draft} preview core={[]} plans={await blogPlans()} />;
    // Enlace de vista previa caducado de una entrada ya publicada: a la
    // entrada (sin `preview`), no un 404. Temporal: la dirección con el token
    // nunca es la buena.
    if (await fetchPlatformBlogPost(slug)) redirect(`/blog/${slug}`);
    notFound();
  }
  const post = await fetchPlatformBlogPost(slug);
  if (!post) {
    // Dirección antigua de una entrada publicada: 308 a la actual.
    const current = await fetchPlatformBlogRedirect(slug);
    if (current) permanentRedirect(`/blog/${current}`);
    notFound();
  }
  const [core, plans] = await Promise.all([platformCoreLd(), blogPlans()]);
  return <PostView post={post} preview={false} core={core} plans={plans} />;
}

/** Los planes de `/precios` para la tarjeta («desde X €») y el bloque `[[planes]]`. */
async function blogPlans(): Promise<PlatformBlogPlans | null> {
  try {
    return await loadPricingViews();
  } catch {
    return null;
  }
}

function PostView({
  post,
  preview,
  core,
  plans,
}: {
  post: PublicPlatformBlogPostDto;
  preview: boolean;
  /** Empresa y sitio (`platformCoreLd`): `author` y `publisher` apuntan a ellos. */
  core: Record<string, unknown>[];
  plans: PlatformBlogPlans | null;
}) {
  const url = `${SITE_URL}/blog/${post.slug}`;
  // Sin ajustes (un API anterior), los de por defecto: la tarjeta final y sin barra.
  const settings = post.blogSettings ?? DEFAULT_PLATFORM_BLOG_SETTINGS;
  // Preguntas de los bloques `[[preguntas]]`: van a Google como `FAQPage` (una sola).
  const faqs = blogFaqItems(post.contentMarkdown, PLATFORM_BLOG);
  const articleId = 'platform-blog-article';
  const updated = blogUpdatedDate(post.publishedAt, post.updatedAt);
  const crumbs = [
    { name: 'Inicio', href: '/' },
    { name: 'Blog', href: '/blog' },
    { name: post.title, href: `/blog/${post.slug}` },
  ];

  return (
    <>
      {preview && (
        <div className="border-b bg-amber-50 px-4 py-2 text-center text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {post.previewState === 'published'
            ? 'Vista previa de una entrada publicada.'
            : 'Vista previa: esta entrada aún no está publicada.'}{' '}
          Solo la ve quien tenga este enlace (caduca en 30 minutos) y Google no la indexa.
        </div>
      )}
      {!preview && <PlatformAttribution />}
      {!preview && (
        <JsonLd
          graph={[
            ...core,
            breadcrumbLd(crumbs),
            {
              // El blog del que forma parte (`isPartOf`), en la misma página.
              '@type': 'Blog',
              '@id': `${SITE_URL}/blog#blog`,
              url: `${SITE_URL}/blog`,
              name: 'Blog de TrasterOS',
              inLanguage: 'es-ES',
              publisher: { '@id': ORGANIZATION_ID },
            },
            {
              '@type': 'BlogPosting',
              '@id': `${url}#article`,
              mainEntityOfPage: url,
              headline: post.title,
              ...(post.excerpt || post.seoDescription
                ? { description: post.excerpt || post.seoDescription }
                : {}),
              // Sin portada, la imagen para redes de la web (Google la pide).
              image: [post.coverImageUrl ?? PLATFORM_SHARE_IMAGE_URL],
              datePublished: post.publishedAt,
              dateModified: post.updatedAt,
              inLanguage: 'es-ES',
              ...(post.categories.length > 0 ? { articleSection: post.categories } : {}),
              author: post.authorName
                ? { '@type': 'Person', name: post.authorName }
                : { '@id': ORGANIZATION_ID },
              publisher: { '@id': ORGANIZATION_ID },
              isPartOf: { '@id': `${SITE_URL}/blog#blog` },
            },
            ...(faqs.length > 0
              ? [
                  {
                    '@type': 'FAQPage',
                    '@id': `${url}#faq`,
                    url,
                    mainEntity: faqs.map((f) => ({
                      '@type': 'Question',
                      name: f.question,
                      acceptedAnswer: { '@type': 'Answer', text: faqAnswerText(f.answer) },
                    })),
                  },
                ]
              : []),
          ]}
        />
      )}
      <article id={articleId} className="container max-w-3xl py-12 md:py-16">
        <Breadcrumbs items={crumbs} />
        <header className="mt-6">
          <h1 className="text-balance text-3xl font-semibold tracking-tight md:text-4xl">
            {post.title}
          </h1>
          {post.excerpt && <p className="mt-4 text-lg text-muted-foreground">{post.excerpt}</p>}
          <p className="mt-4 text-sm text-muted-foreground">
            {post.authorName && <>Por {post.authorName} · </>}
            {post.previewState === 'draft' ? (
              <>Borrador, sin fecha de publicación</>
            ) : (
              <>
                {post.previewState === 'scheduled' ? 'Se publicará el ' : 'Publicada el '}
                <time dateTime={post.publishedAt}>{formatBlogDate(post.publishedAt)}</time>
              </>
            )}
            {!preview && updated && (
              <>
                {' '}
                · Actualizada el <time dateTime={updated}>{formatBlogDate(updated)}</time>
              </>
            )}{' '}
            · {post.readingMinutes} min de lectura
          </p>
          {post.categories.length > 0 && (
            <ul className="mt-3 flex flex-wrap gap-2" aria-label="Categorías">
              {post.categories.map((c) => {
                const slug = blogCategorySlug(c);
                return (
                  <li key={c}>
                    {slug ? (
                      <Link
                        href={`/blog?categoria=${slug}`}
                        className="rounded-full border px-3 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary"
                      >
                        {c}
                      </Link>
                    ) : (
                      // Una categoría hecha solo de signos no tiene filtro.
                      <span className="rounded-full border px-3 py-1 text-xs text-muted-foreground">
                        {c}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </header>
        {post.coverImageUrl && (
          <div className="relative mt-8 aspect-[16/9] w-full overflow-hidden rounded-2xl border bg-muted">
            <Image
              src={post.coverImageUrl}
              alt={post.coverImageAlt}
              fill
              priority
              sizes="(min-width: 768px) 768px, 100vw"
              className="object-cover"
            />
          </div>
        )}
        <div className="mt-10">
          <PlatformBlogContent
            markdown={post.contentMarkdown}
            // La vista previa no mide clics ni envía formularios.
            postSlug={preview ? null : post.slug}
            showToc={post.showToc ?? true}
            coupons={preview ? null : (post.coupons ?? [])}
            endCta={settings.endCta}
            plans={plans}
          />
        </div>
      </article>

      {post.related.length > 0 && (
        <section className="container max-w-5xl pb-12" aria-labelledby="related-title">
          <h2 id="related-title" className="mb-6 text-xl font-semibold tracking-tight">
            Sigue leyendo
          </h2>
          <div className="grid gap-4 md:grid-cols-3">
            {post.related.map((r) => (
              <Link
                key={r.slug}
                href={`/blog/${r.slug}`}
                className="rounded-2xl border bg-card p-5 transition-colors hover:border-primary"
              >
                <p className="font-semibold leading-snug">{r.title}</p>
                <p className="mt-2 text-xs text-muted-foreground">
                  {formatBlogDate(r.publishedAt)} · {r.readingMinutes} min
                </p>
              </Link>
            ))}
          </div>
        </section>
      )}
      <DemoSection place="articulo" />
      <CtaBand />
      {!preview && settings.mobileBar && (
        <PlatformBlogMobileBar postSlug={post.slug} articleId={articleId} demo />
      )}
    </>
  );
}
