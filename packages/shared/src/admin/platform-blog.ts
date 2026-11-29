import { z } from 'zod';

import type { SitemapUrl } from '../web/sitemap-xml';

/**
 * Blog de la web de TrasterOS (`trasteros.pro/blog`): guías para quien gestiona
 * o va a abrir un negocio de trasteros. Lo escribe el super admin (panel admin →
 * Blog de TrasterOS). El contenido es Markdown, que se pinta con una lista
 * cerrada de sintaxis (nunca HTML).
 */
export interface PlatformBlogPostDto {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  contentMarkdown: string;
  coverImageUrl: string | null;
  coverImageAlt: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  authorName: string | null;
  isPublished: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Entrada en el listado público. */
export interface PublicPlatformBlogPostSummaryDto {
  slug: string;
  title: string;
  excerpt: string | null;
  coverImageUrl: string | null;
  /** Texto alternativo de la portada (si no, el título). */
  coverImageAlt: string;
  /** Autor visible; null si no se ha puesto ninguno. */
  authorName: string | null;
  publishedAt: string;
  /** Última modificación (para el `lastmod` del sitemap y la fecha visible). */
  updatedAt: string;
  /** Minutos de lectura aproximados. */
  readingMinutes: number;
}

/** Entrada publicada, con las tres más recientes para «Sigue leyendo». */
export interface PublicPlatformBlogPostDto extends PublicPlatformBlogPostSummaryDto {
  contentMarkdown: string;
  seoTitle: string | null;
  seoDescription: string | null;
  related: PublicPlatformBlogPostSummaryDto[];
}

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

export const CreatePlatformBlogPostSchema = z.object({
  /** Dirección pública; si se omite, se genera del título. */
  slug: optionalText(120),
  title: z.string().trim().min(1, 'Obligatorio').max(200),
  excerpt: optionalText(500),
  contentMarkdown: z.string().trim().min(1, 'Obligatorio').max(80_000),
  seoTitle: optionalText(160),
  seoDescription: optionalText(300),
  coverImageAlt: optionalText(200),
  authorName: optionalText(120),
  isPublished: z.boolean().optional(),
});
export type CreatePlatformBlogPostInput = z.infer<typeof CreatePlatformBlogPostSchema>;

export const UpdatePlatformBlogPostSchema = CreatePlatformBlogPostSchema.partial().refine(
  (v) => Object.values(v).some((field) => field !== undefined),
  { message: 'Debes enviar al menos un campo' },
);
export type UpdatePlatformBlogPostInput = z.infer<typeof UpdatePlatformBlogPostSchema>;

export const RequestPlatformBlogCoverSchema = z.object({
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024, 'Máximo 5 MB'),
  /** Nombre del fichero que verá Google (se limpia; sin él, uno aleatorio). */
  fileName: z.string().trim().max(120).optional(),
});
export type RequestPlatformBlogCoverInput = z.infer<typeof RequestPlatformBlogCoverSchema>;

export const SetPlatformBlogCoverSchema = z.object({
  coverImageKey: z.string().min(1).max(300).nullable(),
});
export type SetPlatformBlogCoverInput = z.infer<typeof SetPlatformBlogCoverSchema>;

/** Minutos de lectura (unas 200 palabras por minuto, mínimo uno). */
export function readingMinutes(markdown: string): number {
  const words = markdown.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

/**
 * Fecha de actualización a enseñar junto a la de publicación. Solo si cae en
 * otro día (hora de Madrid): una errata corregida el mismo día no cuenta.
 */
export function blogUpdatedDate(publishedAt: string, updatedAt: string): string | null {
  const dayOf = (iso: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date(iso));
  return dayOf(updatedAt) > dayOf(publishedAt) ? updatedAt : null;
}

/** Entradas del sitemap del blog: una por entrada publicada, con su `lastmod`. */
export function platformBlogSitemapUrls(
  posts: { slug: string; updatedAt: string }[],
  base: string,
): SitemapUrl[] {
  return posts.map((p) => ({
    loc: `${base}/blog/${p.slug}`,
    lastmod: p.updatedAt,
    changefreq: 'monthly',
    priority: 0.6,
  }));
}
