import { cache } from 'react';

import type {
  PublicSuccessStoryDto,
  PublicSuccessStoryFeatureUseDto,
  PublicSuccessStorySummaryDto,
} from '@storageos/shared';

import {
  ApiUnavailableError,
  SERVER_API_URL,
  internalApiHeaders,
  serverApiTimeout,
} from '@/lib/server-api';

/**
 * Casos de éxito publicados de trasteros.pro. Si el API no responde, error
 * (`ApiUnavailableError`): la página da 5xx y Next sigue sirviendo la última
 * copia buena, en vez de un listado vacío que Google tomaría por real. El
 * listado se guarda 60 s (como el del blog).
 */
export async function fetchSuccessStories(): Promise<PublicSuccessStorySummaryDto[]> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_API_URL}/v1/platform-success-stories`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60 },
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as PublicSuccessStorySummaryDto[];
}

/** Lo mismo para el menú: null si el API no responde (el enlace se queda). */
export async function fetchSuccessStoriesOrNull(): Promise<PublicSuccessStorySummaryDto[] | null> {
  try {
    return await fetchSuccessStories();
  } catch {
    return null;
  }
}

async function fetchJson<T>(path: string): Promise<T | null> {
  let res: Response;
  try {
    // Sin caché: un caso despublicado o con la dirección cambiada no debe seguir
    // saliendo con 200 (Next no borra una copia buena con un 404).
    res = await fetch(`${SERVER_API_URL}/v1/platform-success-stories/${path}`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      cache: 'no-store',
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as T;
}

/** Un caso publicado, o null si no existe. `cache()`: metadatos y página piden uno. */
export const fetchSuccessStory = cache(
  (slug: string): Promise<PublicSuccessStoryDto | null> =>
    fetchJson<PublicSuccessStoryDto>(encodeURIComponent(slug)),
);

/** El caso del enlace de vista previa del panel (también un borrador), o null si caducó. */
export const fetchSuccessStoryPreview = cache(
  (token: string): Promise<PublicSuccessStoryDto | null> =>
    fetchJson<PublicSuccessStoryDto>(`preview/${encodeURIComponent(token)}`),
);

/** Dirección actual de una dirección antigua, o null si no hay redirección. */
export async function fetchSuccessStoryRedirect(slug: string): Promise<string | null> {
  const res = await fetchJson<{ slug: string }>(`${encodeURIComponent(slug)}/redirect`);
  return res?.slug ?? null;
}

/**
 * El caso destacado en la portada (o null: sin caso destacado o con el API
 * caído, la portada sale sin la franja). Se guarda 60 s, como el listado.
 */
export async function fetchFeaturedSuccessStory(): Promise<PublicSuccessStorySummaryDto | null> {
  try {
    const res = await fetch(`${SERVER_API_URL}/v1/platform-success-stories/featured`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    return ((await res.json()) as { story: PublicSuccessStorySummaryDto | null }).story;
  } catch {
    return null;
  }
}

/**
 * Bloques de casos publicados que enlazan una página de funcionalidad (el
 * recuadro «Así lo usa…»). Vacío si no hay o si el API no responde.
 */
export async function fetchSuccessStoryFeatureUses(
  featureSlug: string,
): Promise<PublicSuccessStoryFeatureUseDto[]> {
  try {
    const res = await fetch(
      `${SERVER_API_URL}/v1/platform-success-stories/features/${encodeURIComponent(featureSlug)}`,
      { headers: internalApiHeaders(), signal: serverApiTimeout(), next: { revalidate: 60 } },
    );
    if (!res.ok) return [];
    return (await res.json()) as PublicSuccessStoryFeatureUseDto[];
  } catch {
    return [];
  }
}
