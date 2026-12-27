import { z } from 'zod';

import type { SuccessStoryComputedSnapshotDto } from './success-story-metrics';
import type { SitemapUrl } from '../web/sitemap-xml';

/**
 * Casos de éxito de la web de TrasterOS (`trasteros.pro/casos-de-exito`): cómo
 * trabaja un centro de trasteros con TrasterOS, contado por bloques. Lo escribe
 * el super admin (panel admin → Casos de éxito).
 *
 * Reglas de contenido: sin citas inventadas ni marcas de reseña; las cifras las
 * escribe el dueño (o salen de los datos del centro, PR 2). Una cifra que falta
 * se deja como hueco `[cifra…]`, que impide publicar el bloque que la lleva.
 */

/** Bloques de un caso, en su orden por defecto. */
export const SUCCESS_STORY_BLOCK_KEYS = [
  'centro',
  'reservas',
  'accesos',
  'facturas',
  'impagos',
  'ocupacion',
  'tiempo',
] as const;
export const SuccessStoryBlockKeyEnum = z.enum(SUCCESS_STORY_BLOCK_KEYS);
export type SuccessStoryBlockKey = z.infer<typeof SuccessStoryBlockKeyEnum>;

export const SUCCESS_STORY_BLOCK_LABELS: Record<SuccessStoryBlockKey, string> = {
  centro: 'Diseño y organización del centro',
  reservas: 'Reservas online',
  accesos: 'Accesos automáticos',
  facturas: 'Facturas y contratos',
  impagos: 'Control de impagos',
  ocupacion: 'Seguimiento de la ocupación',
  tiempo: 'Tiempo de gestión ahorrado',
};

/** Páginas de funcionalidad a las que puede enlazar un bloque (`/funcionalidades/<slug>`). */
export const SUCCESS_STORY_FEATURE_SLUGS = [
  'facturacion-veri-factu',
  'cobros-sepa-tarjeta-bizum',
  'control-de-accesos',
  'reserva-online',
  'contratos-firma-electronica',
  'gestion-de-impagos',
  'web-y-seo-local',
  'portal-del-inquilino',
  'plano-de-trasteros',
] as const;
export const SuccessStoryFeatureSlugEnum = z.enum(SUCCESS_STORY_FEATURE_SLUGS);
export type SuccessStoryFeatureSlug = z.infer<typeof SuccessStoryFeatureSlugEnum>;

/**
 * Cifras que se calculan con los datos del centro (PR 2): ver
 * `success-story-metrics.ts` para su definición y cómo se publican.
 */
export const SUCCESS_STORY_COMPUTED_KEYS = [
  'occupancy_now',
  'occupancy_year_ago',
  'units',
  'facilities',
  'online_bookings_pct',
  'auto_access_pct',
  'auto_invoices_month',
  'on_time_pct',
  'auto_collection_pct',
] as const;
export const SuccessStoryComputedKeyEnum = z.enum(SUCCESS_STORY_COMPUTED_KEYS);
export type SuccessStoryComputedKey = z.infer<typeof SuccessStoryComputedKeyEnum>;

/** Imágenes por bloque, cifras destacadas y filas de la tabla de tiempos. */
export const SUCCESS_STORY_MAX_IMAGES = 4;
export const SUCCESS_STORY_MAX_HIGHLIGHTS = 4;
export const SUCCESS_STORY_MAX_TIME_ROWS = 12;

/** Hueco de una cifra por rellenar: `[cifra]` o `[cifra: % de altas online]`. */
export const SUCCESS_STORY_PLACEHOLDER = '[cifra]';
const PLACEHOLDER_RE = /\[\s*cifra[^\]]*\]/i;

export function hasSuccessStoryPlaceholder(text: string | null | undefined): boolean {
  return Boolean(text && PLACEHOLDER_RE.test(text));
}

const slugRe = /^[a-z0-9][a-z0-9-]{0,99}$/;

const ImageKey = z.string().trim().min(1).max(300);

export const SuccessStoryImageSchema = z.object({
  /** Clave en el bucket público (`platform/success-stories/<id>/…`). */
  key: ImageKey,
  /** Texto alternativo: obligatorio para publicar el bloque. */
  alt: z.string().trim().max(200).default(''),
  /** Pie de la imagen (opcional). */
  caption: z.string().trim().max(200).default(''),
});
export type SuccessStoryImageInput = z.infer<typeof SuccessStoryImageSchema>;

/** Una cifra: valor corto («87 %», «12 h») y lo que mide. */
export const SuccessStoryMetricSchema = z.object({
  value: z.string().trim().min(1).max(24),
  label: z.string().trim().min(1).max(100),
  /**
   * Cifra calculada con los datos del centro (fijada con su fecha): «Recalcular»
   * la actualiza. Sin ella, la escribió el dueño a mano.
   */
  source: SuccessStoryComputedKeyEnum.optional(),
});
export type SuccessStoryMetricInput = z.infer<typeof SuccessStoryMetricSchema>;

/** Una tarea del bloque «tiempo»: minutos al mes antes y ahora (estimación del cliente). */
export const SuccessStoryTimeRowSchema = z.object({
  task: z.string().trim().min(1).max(120),
  beforeMinutes: z.number().int().min(0).max(100_000),
  nowMinutes: z.number().int().min(0).max(100_000),
});
export type SuccessStoryTimeRowInput = z.infer<typeof SuccessStoryTimeRowSchema>;

export const SuccessStoryBlockSchema = z.object({
  key: SuccessStoryBlockKeyEnum,
  enabled: z.boolean().default(false),
  title: z.string().trim().max(120).default(''),
  /** «El reto» (Markdown sencillo). */
  challenge: z.string().trim().max(2000).default(''),
  /** «Cómo lo resuelve TrasterOS». */
  solution: z.string().trim().max(3000).default(''),
  /** «Resultado». */
  result: z.string().trim().max(2000).default(''),
  images: z.array(SuccessStoryImageSchema).max(SUCCESS_STORY_MAX_IMAGES).default([]),
  metric: SuccessStoryMetricSchema.nullable().default(null),
  featureSlug: SuccessStoryFeatureSlugEnum.nullable().default(null),
  /** Solo el bloque `tiempo`: tabla «antes / con TrasterOS». */
  timeRows: z.array(SuccessStoryTimeRowSchema).max(SUCCESS_STORY_MAX_TIME_ROWS).default([]),
});
export type SuccessStoryBlockInput = z.infer<typeof SuccessStoryBlockSchema>;

/** Los bloques del caso, en el orden en que se ven (sin repetir ninguno). */
export const SuccessStoryBlocksSchema = z
  .array(SuccessStoryBlockSchema)
  .max(SUCCESS_STORY_BLOCK_KEYS.length)
  .superRefine((blocks, ctx) => {
    const seen = new Set<string>();
    blocks.forEach((b, i) => {
      if (seen.has(b.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'key'],
          message: 'Ese bloque ya está en el caso',
        });
      }
      seen.add(b.key);
      if (b.key !== 'tiempo' && b.timeRows.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'timeRows'],
          message: 'La tabla de tiempos es solo del bloque «Tiempo de gestión ahorrado»',
        });
      }
    });
  });

const websiteUrl = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === '' || /^https:\/\/[^\s/]+\.[^\s]+$/i.test(v), {
    message: 'La web del cliente debe empezar por https://',
  });

const storyFields = {
  name: z.string().trim().min(1).max(120),
  /** Dirección (`/casos-de-exito/<slug>`). Sin ella, a partir del nombre. */
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(slugRe, 'Solo minúsculas, números y guiones')
    .optional(),
  location: z.string().trim().max(120).optional(),
  unitsCount: z.number().int().min(1).max(100_000).nullable().optional(),
  summary: z.string().trim().max(400).optional(),
  websiteUrl: websiteUrl.optional(),
  logoAlt: z.string().trim().max(200).optional(),
  coverImageAlt: z.string().trim().max(200).optional(),
  highlights: z.array(SuccessStoryMetricSchema).max(SUCCESS_STORY_MAX_HIGHLIGHTS).optional(),
  blocks: SuccessStoryBlocksSchema.optional(),
  seoTitle: z.string().trim().max(70).optional(),
  seoDescription: z.string().trim().max(160).optional(),
};

export const CreateSuccessStorySchema = z.object(storyFields);
export type CreateSuccessStoryInput = z.infer<typeof CreateSuccessStorySchema>;

export const UpdateSuccessStorySchema = z.object({
  ...storyFields,
  name: storyFields.name.optional(),
  /** Imágenes subidas con `images/upload-url` (null = quitarla). */
  logoKey: ImageKey.nullable().optional(),
  coverImageKey: ImageKey.nullable().optional(),
  ogImageKey: ImageKey.nullable().optional(),
  isPublished: z.boolean().optional(),
  /** Franja de la portada de trasteros.pro (uno a la vez; solo si está publicado). */
  featuredOnHome: z.boolean().optional(),
});
export type UpdateSuccessStoryInput = z.infer<typeof UpdateSuccessStorySchema>;

export const RequestSuccessStoryImageSchema = z.object({
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024, 'Máximo 5 MB'),
  fileName: z.string().trim().max(120).optional(),
});
export type RequestSuccessStoryImageInput = z.infer<typeof RequestSuccessStoryImageSchema>;

// ── DTO ────────────────────────────────────────────────────────────────────

export interface SuccessStoryImageDto {
  key: string;
  url: string;
  alt: string;
  caption: string;
}

export interface SuccessStoryBlockDto {
  key: SuccessStoryBlockKey;
  enabled: boolean;
  title: string;
  challenge: string;
  solution: string;
  result: string;
  images: SuccessStoryImageDto[];
  metric: SuccessStoryMetricInput | null;
  featureSlug: SuccessStoryFeatureSlug | null;
  timeRows: SuccessStoryTimeRowInput[];
}

/** El caso en el panel admin (todo, también lo que no se publica). */
export interface SuccessStoryDto {
  id: string;
  slug: string;
  name: string;
  location: string | null;
  unitsCount: number | null;
  summary: string;
  websiteUrl: string | null;
  logoKey: string | null;
  logoUrl: string | null;
  logoAlt: string;
  coverImageKey: string | null;
  coverImageUrl: string | null;
  coverImageAlt: string;
  ogImageKey: string | null;
  ogImageUrl: string | null;
  highlights: SuccessStoryMetricInput[];
  blocks: SuccessStoryBlockDto[];
  seoTitle: string | null;
  seoDescription: string | null;
  isPublished: boolean;
  publishedAt: string | null;
  /** Franja de la portada de trasteros.pro (uno a la vez). */
  featuredOnHome: boolean;
  /** Centro (tenant) del que salen las cifras calculadas. */
  tenantId: string | null;
  tenantName: string | null;
  /** Último cálculo con los datos del centro (propuestas; no se publica solo). */
  computedMetrics: SuccessStoryComputedSnapshotDto | null;
  /** Día de los datos de las cifras calculadas publicadas («datos de diciembre de 2026»). */
  metricsAsOf: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SuccessStoryPreviewDto {
  url: string;
  expiresAt: string;
}

export interface SuccessStoryImageUploadDto {
  uploadUrl: string;
  key: string;
  url: string;
  expiresIn: number;
  requiredHeaders: Record<string, string>;
  /** Campos del formulario firmado; null = subida con PUT. */
  formFields: Record<string, string> | null;
}

/** Tarjeta del listado público. */
export interface PublicSuccessStorySummaryDto {
  slug: string;
  name: string;
  location: string | null;
  unitsCount: number | null;
  summary: string;
  logoUrl: string | null;
  logoAlt: string;
  coverImageUrl: string | null;
  coverImageAlt: string;
  highlights: SuccessStoryMetricInput[];
  /** Día de los datos de las cifras calculadas (null si ninguna lo es). */
  metricsAsOf: string | null;
  publishedAt: string;
  updatedAt: string;
}

/** El caso publicado: solo los bloques activos, en su orden. */
export interface PublicSuccessStoryDto extends PublicSuccessStorySummaryDto {
  websiteUrl: string | null;
  blocks: SuccessStoryBlockDto[];
  seoTitle: string | null;
  seoDescription: string | null;
  ogImageUrl: string | null;
  /** Solo en la vista previa del panel. */
  preview?: boolean;
  previewState?: 'draft' | 'published';
}

// ── Reglas puras ────────────────────────────────────────────────────────────

/** Bloques vacíos con su orden por defecto (un caso nuevo los trae todos apagados). */
export function defaultSuccessStoryBlocks(): SuccessStoryBlockInput[] {
  return SUCCESS_STORY_BLOCK_KEYS.map((key) => ({
    key,
    enabled: false,
    title: SUCCESS_STORY_BLOCK_LABELS[key],
    challenge: '',
    solution: '',
    result: '',
    images: [],
    metric: null,
    featureSlug: null,
    timeRows: [],
  }));
}

/** Horas ahorradas al mes con la tabla de tiempos (antes − ahora; nunca negativo). */
export function successStoryTimeSaved(rows: readonly SuccessStoryTimeRowInput[]): {
  beforeMinutes: number;
  nowMinutes: number;
  savedMinutes: number;
  savedHours: number;
} {
  const beforeMinutes = rows.reduce((s, r) => s + r.beforeMinutes, 0);
  const nowMinutes = rows.reduce((s, r) => s + r.nowMinutes, 0);
  const savedMinutes = Math.max(0, beforeMinutes - nowMinutes);
  return {
    beforeMinutes,
    nowMinutes,
    savedMinutes,
    savedHours: Math.round((savedMinutes / 60) * 10) / 10,
  };
}

/** Minutos en horas legibles («1,5 h», «45 min»). */
export function formatSuccessStoryMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours.toLocaleString('es-ES')} h`;
}

export interface SuccessStoryIssue {
  code:
    | 'no_blocks'
    | 'block_empty'
    | 'image_without_alt'
    | 'placeholder'
    | 'cover_without_alt'
    | 'logo_without_alt'
    | 'no_cover'
    | 'no_logo'
    | 'no_highlights'
    | 'no_location'
    | 'no_units'
    | 'no_summary'
    | 'no_seo_description'
    | 'time_no_rows';
  message: string;
  /** Bloque al que se refiere, si es de un bloque. */
  blockKey?: SuccessStoryBlockKey;
}

/** Lo que mira la comprobación antes de publicar (vale para el DTO y para la entrada). */
export interface SuccessStoryForCheck {
  summary: string | null;
  location: string | null;
  unitsCount: number | null;
  hasLogo: boolean;
  logoAlt: string | null;
  hasCover: boolean;
  coverImageAlt: string | null;
  seoDescription: string | null;
  highlights: readonly { value: string; label: string }[];
  blocks: readonly {
    key: SuccessStoryBlockKey;
    enabled: boolean;
    title: string;
    challenge: string;
    solution: string;
    result: string;
    images: readonly { alt: string; caption: string }[];
    metric: { value: string; label: string } | null;
    timeRows: readonly unknown[];
  }[];
}

/**
 * Avisos antes de publicar. Los `errors` impiden publicar (y guardar un caso ya
 * publicado): bloques activos vacíos, imágenes sin texto alternativo y huecos
 * de cifras sin rellenar. Los `warnings` solo avisan.
 */
export function successStoryPublishIssues(story: SuccessStoryForCheck): {
  errors: SuccessStoryIssue[];
  warnings: SuccessStoryIssue[];
} {
  const errors: SuccessStoryIssue[] = [];
  const warnings: SuccessStoryIssue[] = [];
  const active = story.blocks.filter((b) => b.enabled);
  if (active.length === 0) {
    errors.push({ code: 'no_blocks', message: 'Activa al menos un bloque.' });
  }
  for (const b of active) {
    const name = `«${b.title.trim() || SUCCESS_STORY_BLOCK_LABELS[b.key]}»`;
    const missing = [
      b.title.trim() ? null : 'el título',
      b.challenge.trim() ? null : '«El reto»',
      b.solution.trim() ? null : '«Cómo lo resuelve TrasterOS»',
      b.result.trim() ? null : '«Resultado»',
    ].filter((m): m is string => m !== null);
    if (missing.length > 0) {
      errors.push({
        code: 'block_empty',
        blockKey: b.key,
        message: `Al bloque ${name} le falta ${missing.join(', ')}.`,
      });
    }
    const noAlt = b.images.filter((i) => !i.alt.trim()).length;
    if (noAlt > 0) {
      errors.push({
        code: 'image_without_alt',
        blockKey: b.key,
        message: `En el bloque ${name} hay ${noAlt === 1 ? 'una imagen' : `${noAlt} imágenes`} sin texto alternativo.`,
      });
    }
    const texts = [
      b.title,
      b.challenge,
      b.solution,
      b.result,
      b.metric?.value,
      b.metric?.label,
      ...b.images.flatMap((i) => [i.alt, i.caption]),
    ];
    if (texts.some((t) => hasSuccessStoryPlaceholder(t))) {
      errors.push({
        code: 'placeholder',
        blockKey: b.key,
        message: `El bloque ${name} tiene una cifra por rellenar (${SUCCESS_STORY_PLACEHOLDER}): rellénala o apaga el bloque.`,
      });
    }
    if (b.key === 'tiempo' && b.timeRows.length === 0) {
      warnings.push({
        code: 'time_no_rows',
        blockKey: b.key,
        message: 'El bloque de tiempo no tiene la tabla «antes / con TrasterOS».',
      });
    }
  }
  if (
    hasSuccessStoryPlaceholder(story.summary) ||
    story.highlights.some((h) => hasSuccessStoryPlaceholder(`${h.value} ${h.label}`))
  ) {
    errors.push({
      code: 'placeholder',
      message: `El resumen o las cifras destacadas tienen una cifra por rellenar (${SUCCESS_STORY_PLACEHOLDER}).`,
    });
  }
  if (story.hasCover && !story.coverImageAlt?.trim()) {
    errors.push({ code: 'cover_without_alt', message: 'La portada no tiene texto alternativo.' });
  }
  if (story.hasLogo && !story.logoAlt?.trim()) {
    errors.push({ code: 'logo_without_alt', message: 'El logo no tiene texto alternativo.' });
  }
  if (!story.hasCover) warnings.push({ code: 'no_cover', message: 'El caso no tiene portada.' });
  if (!story.hasLogo) warnings.push({ code: 'no_logo', message: 'Falta el logo del cliente.' });
  if (!story.summary?.trim()) warnings.push({ code: 'no_summary', message: 'Falta el resumen.' });
  if (story.highlights.length === 0) {
    warnings.push({ code: 'no_highlights', message: 'No hay cifras destacadas.' });
  }
  if (!story.location?.trim()) {
    warnings.push({ code: 'no_location', message: 'Falta la localidad del centro.' });
  }
  if (!story.unitsCount) {
    warnings.push({ code: 'no_units', message: 'Falta el número de trasteros.' });
  }
  if (!story.seoDescription?.trim()) {
    warnings.push({
      code: 'no_seo_description',
      message: 'Sin descripción para Google: se usará el resumen.',
    });
  }
  return { errors, warnings };
}

/** Lo que comprueba `successStoryPublishIssues` a partir del caso del panel. */
export function successStoryCheckOf(s: SuccessStoryDto): SuccessStoryForCheck {
  return {
    summary: s.summary,
    location: s.location,
    unitsCount: s.unitsCount,
    hasLogo: Boolean(s.logoKey),
    logoAlt: s.logoAlt,
    hasCover: Boolean(s.coverImageKey),
    coverImageAlt: s.coverImageAlt,
    seoDescription: s.seoDescription,
    highlights: s.highlights,
    blocks: s.blocks,
  };
}

/** Campaña con la que entran en Leads los formularios de un caso. */
export function successStoryCampaign(slug: string): string {
  return `caso-${slug}`;
}

/** Dirección pública de un caso. */
export function successStoryPath(slug: string): string {
  return `/casos-de-exito/${slug}`;
}

/** Entradas del sitemap: el listado (si hay casos) y cada caso publicado con su `lastmod`. */
export function successStorySitemapUrls(
  stories: readonly { slug: string; updatedAt: string }[],
  base: string,
): SitemapUrl[] {
  if (stories.length === 0) return [];
  const latest = stories.map((s) => s.updatedAt).sort((a, b) => (a < b ? 1 : -1))[0];
  return [
    {
      loc: `${base}/casos-de-exito`,
      ...(latest ? { lastmod: latest } : {}),
      changefreq: 'monthly',
      priority: 0.7,
    },
    ...stories.map((s) => ({
      loc: `${base}${successStoryPath(s.slug)}`,
      lastmod: s.updatedAt,
      changefreq: 'monthly' as const,
      priority: 0.7,
    })),
  ];
}
