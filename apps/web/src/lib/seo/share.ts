import type { Metadata } from 'next';

import { SITE_URL } from '@/lib/marketing/site';

/**
 * Imagen para redes de la plataforma: la de `app/opengraph-image.tsx` (la que
 * se sube en el panel admin → Web de TrasterOS → SEO, o la genérica si no hay).
 * Ruta relativa: `metadataBase` la resuelve a la dirección absoluta. Esa ruta
 * existe tal cual porque el fichero vive fuera de los grupos de rutas (dentro
 * de uno, Next le añade un sufijo y la dirección daba 404).
 */
export const PLATFORM_SHARE_IMAGE = '/opengraph-image';

/** La misma imagen con su dirección absoluta (para los datos estructurados). */
export const PLATFORM_SHARE_IMAGE_URL = `${SITE_URL}${PLATFORM_SHARE_IMAGE}`;

/**
 * Bloque `openGraph` de una página interior de la plataforma. Declara su
 * propia `url` (sin ella, Next hereda la de la portada) y la imagen para redes.
 * `image` solo se usa cuando la página tiene una propia (p. ej. la portada de
 * un artículo del blog).
 */
export function shareOpenGraph(args: {
  path: string;
  title: string;
  description?: string;
  type?: 'website' | 'article';
  image?: { url: string; alt?: string };
}): NonNullable<Metadata['openGraph']> {
  return {
    type: args.type ?? 'website',
    url: `${SITE_URL}${args.path}`,
    title: args.title,
    ...(args.description ? { description: args.description } : {}),
    siteName: 'TrasterOS',
    locale: 'es_ES',
    images: [args.image ?? { url: PLATFORM_SHARE_IMAGE, alt: 'TrasterOS' }],
  } as NonNullable<Metadata['openGraph']>;
}

/**
 * Tarjeta de X/Twitter de una página interior. Sin ella, Next hereda la del
 * layout raíz (título y texto genéricos de TrasterOS) y no la rellena con el
 * Open Graph de la página.
 */
export function shareTwitter(args: {
  title: string;
  description?: string;
  image?: string;
}): NonNullable<Metadata['twitter']> {
  return {
    card: 'summary_large_image',
    title: args.title,
    ...(args.description ? { description: args.description } : {}),
    images: [args.image ?? PLATFORM_SHARE_IMAGE],
  };
}

/** `openGraph` y `twitter` de una página interior, de una vez. */
export function shareMetadata(args: {
  path: string;
  title: string;
  description?: string;
  type?: 'website' | 'article';
  image?: { url: string; alt?: string };
}): Pick<Metadata, 'openGraph' | 'twitter'> {
  return {
    openGraph: shareOpenGraph(args),
    twitter: shareTwitter({
      title: args.title,
      ...(args.description ? { description: args.description } : {}),
      ...(args.image ? { image: args.image.url } : {}),
    }),
  };
}
