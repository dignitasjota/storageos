import { z } from 'zod';

import { isBlogCtaHref } from '../blog/content';
import { BLOG_CATEGORY_MAX_LENGTH, BLOG_MAX_CATEGORIES, blogCategorySlug } from '../blog/meta';

import type { PublicBlogCouponDto } from '../blog/cta';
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
  /** Categorías (hasta 3), en el orden en que se escribieron. */
  categories: string[];
  /** Índice «En este artículo» al principio (si tiene 3 subtítulos o más). */
  showToc: boolean;
  /** Entradas relacionadas elegidas a mano (hasta 3); vacío = las 3 últimas. */
  relatedPostIds: string[];
  isPublished: boolean;
  publishedAt: string | null;
  /** Publicación programada (fecha y hora futuras), o null. */
  publishAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Entrada en la lista del panel: sin el texto (se pide al abrirla). */
export type PlatformBlogPostListItemDto = Omit<PlatformBlogPostDto, 'contentMarkdown'>;

/** Enlace temporal para ver un borrador como lo vería el lector (sin publicarlo). */
export interface PlatformBlogPreviewDto {
  url: string;
  expiresAt: string;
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
  /** Categorías de la entrada (vacío si no tiene). */
  categories: string[];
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
  /** Índice de subtítulos al principio (falta si el API es anterior: se enseña). */
  showToc?: boolean;
  /** Cupones de la entrada que se pueden usar ahora (los demás no se enseñan). */
  coupons?: PublicBlogCouponDto[];
  /** Llamada a la acción final y barra del móvil (faltan si el API es anterior). */
  blogSettings?: PlatformBlogSettings;
  /** true solo en la vista previa del panel (la página va con `noindex`). */
  preview?: boolean;
  /** Solo en la vista previa: si ya está publicada, programada o en borrador. */
  previewState?: 'published' | 'scheduled' | 'draft';
}

const optionalText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

/** Entradas relacionadas al final de cada entrada. */
export const PLATFORM_BLOG_MAX_RELATED = 3;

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
  /** Hasta 3 categorías cortas (se quitan las vacías y las repetidas al guardar). */
  categories: z
    .array(
      z
        .string()
        .trim()
        .min(1, 'Obligatorio')
        .max(BLOG_CATEGORY_MAX_LENGTH, `Máximo ${BLOG_CATEGORY_MAX_LENGTH} caracteres`),
    )
    .max(BLOG_MAX_CATEGORIES, `Máximo ${BLOG_MAX_CATEGORIES} categorías`)
    .optional(),
  /** Enseñar el índice de subtítulos (por defecto, sí). */
  showToc: z.boolean().optional(),
  /** Hasta 3 entradas relacionadas, en orden; vacío = las 3 últimas publicadas. */
  relatedPostIds: z
    .array(z.string().uuid())
    .max(PLATFORM_BLOG_MAX_RELATED, `Máximo ${PLATFORM_BLOG_MAX_RELATED} entradas`)
    .optional(),
  isPublished: z.boolean().optional(),
  /**
   * Programar la publicación (instante futuro, con zona). La entrada queda en
   * borrador hasta entonces; `null` cancela la programación.
   */
  publishAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export type CreatePlatformBlogPostInput = z.infer<typeof CreatePlatformBlogPostSchema>;

export const UpdatePlatformBlogPostSchema = CreatePlatformBlogPostSchema.partial()
  .extend({
    /** Corregir la fecha de publicación que ven el lector y Google (nunca futura). */
    publishedAt: z.string().datetime({ offset: true }).optional(),
    /**
     * `updatedAt` de la versión que se estaba editando: si ya no es la guardada
     * (otra pestaña, publicación programada) no se pisa (409 `blog_post_changed`).
     */
    expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine(
    ({ expectedUpdatedAt: _version, ...v }) => Object.values(v).some((f) => f !== undefined),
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

// ── Llamadas a la acción del blog de trasteros.pro ──────────────────────────

const platformCtaHref = z
  .string()
  .trim()
  .max(300)
  .refine(
    (v) => isBlogCtaHref(v, 'platform'),
    'Destino no válido (una ruta como /register o https://…)',
  );

/** Tarjeta que sale al final de todas las entradas (si no acaban ya en una). */
export const PlatformBlogEndCtaSchema = z.object({
  enabled: z.boolean(),
  title: z.string().trim().min(1, 'Obligatorio').max(120),
  text: z.string().trim().max(300),
  buttonLabel: z.string().trim().min(1, 'Obligatorio').max(60),
  href: platformCtaHref,
});
export type PlatformBlogEndCta = z.infer<typeof PlatformBlogEndCtaSchema>;

export const PlatformBlogSettingsSchema = z.object({
  endCta: PlatformBlogEndCtaSchema,
  /** Barra fija abajo en el móvil («Probar gratis» y «Pedir demo») al bajar por la entrada. */
  mobileBar: z.boolean(),
});
export type PlatformBlogSettings = z.infer<typeof PlatformBlogSettingsSchema>;

export const DEFAULT_PLATFORM_BLOG_SETTINGS: PlatformBlogSettings = {
  endCta: {
    enabled: true,
    title: 'Prueba TrasterOS 30 días gratis',
    text: 'Reserva online, contratos con firma electrónica, cobros automáticos y facturación Veri*Factu en un solo programa. Sin tarjeta ni permanencia.',
    buttonLabel: 'Probar gratis',
    href: '/register',
  },
  // Apagada hasta que se active: cambia el aspecto de las entradas en el móvil.
  mobileBar: false,
};

/** Ajustes guardados (jsonb) → completos; lo que falte o no valga, el de por defecto. */
export function parsePlatformBlogSettings(raw: unknown): PlatformBlogSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const end = PlatformBlogEndCtaSchema.safeParse({
    ...DEFAULT_PLATFORM_BLOG_SETTINGS.endCta,
    ...((r.endCta && typeof r.endCta === 'object' ? r.endCta : {}) as object),
  });
  return {
    endCta: end.success ? end.data : DEFAULT_PLATFORM_BLOG_SETTINGS.endCta,
    mobileBar:
      typeof r.mobileBar === 'boolean' ? r.mobileBar : DEFAULT_PLATFORM_BLOG_SETTINGS.mobileBar,
  };
}

/** Lo que ha traído una entrada del blog de trasteros.pro en un periodo. */
export interface PlatformBlogPostStatsDto {
  postId: string;
  slug: string;
  /** Clics en sus llamadas a la acción (medición propia, sin datos personales). */
  ctaClicks: number;
  /** Formularios (blog, demo, contacto, calculadora) que salieron de la entrada. */
  leads: number;
  /** Cuentas creadas que salieron de la entrada. */
  signups: number;
}

export interface PlatformBlogStatsDto {
  days: number;
  posts: PlatformBlogPostStatsDto[];
}

// ── Historial de versiones ──────────────────────────────────────────────────

/** Versiones anteriores que se guardan de cada entrada. */
export const PLATFORM_BLOG_MAX_VERSIONS = 30;

/** Una versión anterior en la lista (sin el texto). */
export interface PlatformBlogVersionSummaryDto {
  id: string;
  /** Cuándo se había guardado ese contenido. */
  savedAt: string;
  /** Cuándo se sustituyó por otro. */
  replacedAt: string;
  title: string;
  characters: number;
  /** La entrada estaba publicada con este contenido. */
  wasPublished: boolean;
}

export interface PlatformBlogVersionDto extends PlatformBlogVersionSummaryDto {
  excerpt: string | null;
  contentMarkdown: string;
  seoTitle: string | null;
  seoDescription: string | null;
  coverImageAlt: string | null;
  authorName: string | null;
  categories: string[];
  showToc: boolean;
}

export const RestorePlatformBlogVersionSchema = z.object({
  /** `updatedAt` de la entrada tal como se está viendo (409 `blog_post_changed`). */
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});
export type RestorePlatformBlogVersionInput = z.infer<typeof RestorePlatformBlogVersionSchema>;

/** Direcciones de entradas y casos de éxito, para comprobar los enlaces de un texto. */
export interface PlatformBlogLinkTargetsDto {
  published: string[];
  unpublished: string[];
}

// ── Cifras de Google ────────────────────────────────────────────────────────

export interface PlatformBlogSearchQueryDto {
  query: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

export interface PlatformBlogPostSearchDto {
  postId: string;
  clicks: number;
  impressions: number;
  /** Posición media ponderada por apariciones; null sin datos. */
  position: number | null;
  /** Las búsquedas con las que más se ve (hasta 5). */
  queries: PlatformBlogSearchQueryDto[];
}

/** Lo que dice Search Console de cada entrada (datos ya descargados por SEO Avanzado). */
export interface PlatformBlogSearchStatsDto {
  days: number;
  /** `no_project`: nadie ha conectado trasteros.pro; `no_data`: aún no hay datos. */
  status: 'ok' | 'no_project' | 'no_data';
  from: string | null;
  to: string | null;
  /** Solo las entradas que han salido alguna vez en el periodo. */
  posts: PlatformBlogPostSearchDto[];
}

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

/** Categoría del blog con su dirección del filtro y cuántas entradas publicadas tiene. */
export interface PlatformBlogCategory {
  name: string;
  slug: string;
  count: number;
}

/**
 * Categorías de las entradas publicadas, de más a menos usadas (empate: por
 * nombre). Dos que solo cambian en mayúsculas o acentos cuentan como una (se
 * enseña el nombre de la primera que aparece).
 */
export function platformBlogCategories(
  posts: readonly { categories: readonly string[] }[],
): PlatformBlogCategory[] {
  const bySlug = new Map<string, PlatformBlogCategory>();
  for (const post of posts) {
    const seen = new Set<string>();
    for (const name of post.categories) {
      const slug = blogCategorySlug(name);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const cat = bySlug.get(slug);
      if (cat) cat.count += 1;
      else bySlug.set(slug, { name, slug, count: 1 });
    }
  }
  return [...bySlug.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'es'),
  );
}

/** Entradas de una categoría (por su slug); sin slug, todas. */
export function filterPlatformBlogByCategory<T extends { categories: readonly string[] }>(
  posts: readonly T[],
  categorySlug: string | null | undefined,
): T[] {
  if (!categorySlug) return [...posts];
  return posts.filter((p) => p.categories.some((c) => blogCategorySlug(c) === categorySlug));
}
