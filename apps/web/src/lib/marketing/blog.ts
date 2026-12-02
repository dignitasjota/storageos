import { cache } from 'react';

import type {
  PublicPlatformBlogPostDto,
  PublicPlatformBlogPostSummaryDto,
} from '@storageos/shared';

import {
  ApiUnavailableError,
  SERVER_API_URL,
  internalApiHeaders,
  serverApiTimeout,
} from '@/lib/server-api';

/**
 * Entradas publicadas del blog de TrasterOS. Si el API no responde, error
 * (`ApiUnavailableError`): la página da 5xx y Next sigue sirviendo la última
 * copia buena, en vez de un blog vacío con 200 que Google tomaría por real.
 * El listado sí se guarda 60 s: siempre responde 200.
 */
export async function fetchPlatformBlogPosts(): Promise<PublicPlatformBlogPostSummaryDto[]> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_API_URL}/v1/platform-blog`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60 },
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as PublicPlatformBlogPostSummaryDto[];
}

/**
 * Lo mismo, para lo que no debe tumbar la página si el API no responde (el
 * menú, las últimas guías de la portada): null en ese caso.
 */
export async function fetchPlatformBlogPostsOrNull(): Promise<
  PublicPlatformBlogPostSummaryDto[] | null
> {
  try {
    return await fetchPlatformBlogPosts();
  } catch {
    return null;
  }
}

/**
 * Una entrada publicada, o null si no existe. Caída de la API → error (5xx, no 404).
 *
 * Sin caché de datos: Next solo guarda las respuestas 200 y, al revalidar, un
 * 404 no borra la copia anterior. Con caché, una entrada despublicada o con la
 * dirección cambiada seguía saliendo con 200 en las direcciones ya visitadas
 * hasta el siguiente despliegue (lo mismo que se corrigió en las landings de
 * promoción). `cache()` evita pedirla dos veces (metadatos y página).
 */
export const fetchPlatformBlogPost = cache(async function fetchPlatformBlogPost(
  slug: string,
): Promise<PublicPlatformBlogPostDto | null> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_API_URL}/v1/platform-blog/${encodeURIComponent(slug)}`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      cache: 'no-store',
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as PublicPlatformBlogPostDto;
});

/**
 * Entrada del enlace de vista previa del panel (también un borrador), o null si
 * caducó o no vale. Sin caché: el borrador cambia mientras se escribe.
 */
export async function fetchPlatformBlogPreview(
  token: string,
): Promise<PublicPlatformBlogPostDto | null> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_API_URL}/v1/platform-blog/preview/${encodeURIComponent(token)}`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      cache: 'no-store',
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return (await res.json()) as PublicPlatformBlogPostDto;
}

/**
 * Dirección actual de una entrada a la que se llega por una dirección antigua,
 * o null si no hay redirección. Caída de la API → error (5xx, no 404). Sin
 * caché, por lo mismo que la entrada: un 404 guardado no se olvidaría.
 */
export async function fetchPlatformBlogRedirect(slug: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_API_URL}/v1/platform-blog/${encodeURIComponent(slug)}/redirect`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      cache: 'no-store',
    });
  } catch {
    throw new ApiUnavailableError(0);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiUnavailableError(res.status);
  return ((await res.json()) as { slug: string }).slug;
}

export function formatBlogDate(iso: string): string {
  return new Date(iso).toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  });
}
