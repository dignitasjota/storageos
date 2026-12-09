import { successStoryPath } from '@storageos/shared';
import { notFound, permanentRedirect, redirect } from 'next/navigation';

import type { Metadata } from 'next';

import { SuccessStoryView } from '@/components/marketing/success-story-view';
import { platformCoreLd } from '@/lib/marketing/organization-ld';
import {
  fetchSuccessStory,
  fetchSuccessStoryPreview,
  fetchSuccessStoryRedirect,
} from '@/lib/marketing/success-stories';
import { shareMetadata } from '@/lib/seo/share';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Token de la vista previa (`?preview=`), si lo hay. */
async function previewToken(searchParams: SearchParams): Promise<string | undefined> {
  const v = (await searchParams).preview;
  const token = Array.isArray(v) ? v[0] : v;
  return token?.trim() || undefined;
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
    const draft = await fetchSuccessStoryPreview(token);
    return {
      title: { absolute: `Vista previa: ${draft?.name ?? 'no disponible'} | TrasterOS` },
      robots: { index: false, follow: false },
    };
  }
  const story = await fetchSuccessStory((await params).slug);
  if (!story) {
    return { title: { absolute: 'Página no encontrada · TrasterOS' }, robots: { index: false } };
  }
  const path = successStoryPath(story.slug);
  const title = story.seoTitle || `${story.name}: caso de éxito con TrasterOS`;
  const description = story.seoDescription || story.summary || undefined;
  const image = story.ogImageUrl ?? story.coverImageUrl;
  return {
    title: { absolute: title },
    ...(description ? { description } : {}),
    alternates: { canonical: path },
    ...shareMetadata({
      path,
      title,
      ...(description ? { description } : {}),
      type: 'article',
      ...(image
        ? { image: { url: image, alt: story.ogImageUrl ? story.name : story.coverImageAlt } }
        : {}),
    }),
  };
}

export default async function SuccessStoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: SearchParams;
}) {
  const { slug } = await params;
  const token = await previewToken(searchParams);
  if (token) {
    const draft = await fetchSuccessStoryPreview(token);
    if (draft) return <SuccessStoryView story={draft} preview core={[]} />;
    // Enlace caducado de un caso ya publicado: al caso (sin `preview`), no un 404.
    if (await fetchSuccessStory(slug)) redirect(successStoryPath(slug));
    notFound();
  }
  const story = await fetchSuccessStory(slug);
  if (!story) {
    // Dirección antigua de un caso publicado: 308 a la actual.
    const current = await fetchSuccessStoryRedirect(slug);
    if (current) permanentRedirect(successStoryPath(current));
    notFound();
  }
  return <SuccessStoryView story={story} preview={false} core={await platformCoreLd()} />;
}
