import { z } from 'zod';

import { TenantFeatures, type TenantFeature } from '../features';
import { toEmbedVideoUrl } from '../web/embeds';

import { isPanelRoute } from './panel-routes';
import { helpStepParts } from './steps';
import { HELP_TOPIC_GROUPS, type HelpTopic } from './topics';

/** Id de una guía (ancla `/help#id`): minúsculas, números y guiones. */
export const HELP_TOPIC_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Enlace de una guía: solo a pantallas del panel (`/…`), nunca fuera. */
export const HELP_TOPIC_LINK_RE = /^\/(?![/\\])[^\s\\]*$/;

export const HELP_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const HELP_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Carpeta del bucket público donde van las imágenes de las guías. */
export const HELP_IMAGE_PREFIX = 'platform/help/';

export const HelpTopicLinkSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, 'Cada enlace necesita un texto')
    .max(60, 'El texto de un enlace no puede pasar de 60 caracteres'),
  href: z
    .string()
    .trim()
    .max(300, 'La dirección de un enlace es demasiado larga')
    .regex(HELP_TOPIC_LINK_RE, 'Solo enlaces a pantallas del panel (empiezan por «/»)')
    .refine(isPanelRoute, 'Esa pantalla no existe en el panel'),
});

/** Un paso: el texto admite `**negrita**` y `[texto](/pantalla)`. */
const HelpTopicStepSchema = z
  .string()
  .trim()
  .min(1, 'Un paso no puede estar vacío')
  .max(400, 'Un paso no puede pasar de 400 caracteres')
  .refine(
    (step) => helpStepParts(step).every((p) => p.kind !== 'link' || isPanelRoute(p.href)),
    'Un enlace dentro de un paso lleva a una pantalla que no existe',
  );

export const HelpTopicContentSchema = z.object({
  group: z.enum(HELP_TOPIC_GROUPS, { errorMap: () => ({ message: 'Elige un grupo' }) }),
  title: z
    .string()
    .trim()
    .min(3, 'El título necesita al menos 3 caracteres')
    .max(120, 'El título no puede pasar de 120 caracteres'),
  summary: z
    .string()
    .trim()
    .min(3, 'El resumen necesita al menos 3 caracteres')
    .max(300, 'El resumen no puede pasar de 300 caracteres'),
  steps: z
    .array(HelpTopicStepSchema)
    .min(1, 'Añade al menos un paso')
    .max(12, 'Una guía admite hasta 12 pasos'),
  links: z.array(HelpTopicLinkSchema).max(8, 'Una guía admite hasta 8 enlaces'),
  keywords: z.string().trim().max(300, 'Las palabras clave no pueden pasar de 300').nullish(),
  feature: z
    .enum(TenantFeatures, { errorMap: () => ({ message: 'Función del plan no válida' }) })
    .nullish(),
});
export type HelpTopicContentInput = z.infer<typeof HelpTopicContentSchema>;

/** URL de YouTube o Vimeo; `''` o null la quita. */
const VideoUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || toEmbedVideoUrl(v) !== null, 'Solo vídeos de YouTube o Vimeo')
  .nullish();

const ImageKeySchema = z
  .string()
  .max(300)
  .refine((k) => k.startsWith(HELP_IMAGE_PREFIX) && !k.includes('..'), 'Imagen no válida')
  .nullish();

/** Guía nueva (que no está en el código). */
export const CreateHelpTopicSchema = z.object({
  id: z
    .string()
    .trim()
    .min(2, 'El identificador necesita al menos 2 caracteres')
    .max(60, 'El identificador no puede pasar de 60 caracteres')
    .regex(HELP_TOPIC_ID_RE, 'El identificador solo admite minúsculas, números y guiones'),
  content: HelpTopicContentSchema,
  imageKey: ImageKeySchema,
  videoUrl: VideoUrlSchema,
  position: z.number().int().min(0).max(100000).nullish(),
  published: z.boolean().optional(),
});
export type CreateHelpTopicInput = z.infer<typeof CreateHelpTopicSchema>;

/**
 * Cambios de una guía (lo que no se envía no se toca). En una guía del código,
 * `content: null` vuelve a su texto original.
 */
export const UpdateHelpTopicSchema = z.object({
  /**
   * `updatedAt` de la guía cuando se abrió el formulario (`null` si aún no
   * tenía cambios guardados). Si otra persona la ha cambiado desde entonces,
   * el API responde 409 en vez de pisar su trabajo.
   */
  expectedUpdatedAt: z.string().max(40).nullable().optional(),
  content: HelpTopicContentSchema.nullable().optional(),
  imageKey: ImageKeySchema,
  videoUrl: VideoUrlSchema,
  position: z.number().int().min(0).max(100000).nullish(),
  published: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
export type UpdateHelpTopicInput = z.infer<typeof UpdateHelpTopicSchema>;

/** Imagen ya subida cuya validez se comprueba antes de guardar la guía. */
export const ConfirmHelpImageSchema = z.object({ key: z.string().max(300) });

export const RequestHelpImageUploadSchema = z.object({
  mimeType: z.enum(HELP_IMAGE_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(HELP_IMAGE_MAX_BYTES),
});
export type RequestHelpImageUploadInput = z.infer<typeof RequestHelpImageUploadSchema>;

/** Guía tal como la ve el panel del tenant. */
export type HelpTopicDto = HelpTopic & {
  /** Imagen de la guía (bucket público). */
  imageUrl: string | null;
  /** Vídeo ya convertido a su dirección de embed (YouTube/Vimeo). */
  videoEmbedUrl: string | null;
};

/** Guía en el panel de administración, con su origen y su estado. */
export type AdminHelpTopicDto = HelpTopicDto & {
  /** `code`: viene con la aplicación; `custom`: creada desde el panel. */
  source: 'code' | 'custom';
  /** Guía del código con el texto cambiado desde el panel. */
  edited: boolean;
  hidden: boolean;
  published: boolean;
  position: number;
  videoUrl: string | null;
  imageKey: string | null;
  updatedAt: string | null;
  /** La guía tal como viene en el código (null en las creadas). */
  original: HelpTopic | null;
  /** El orden se ha fijado desde el panel (no es el del código). */
  positionChanged: boolean;
  /** El código ha corregido la guía después de que se editara su texto en el panel. */
  originalChanged: boolean;
};

export interface HelpImageUploadDto {
  uploadUrl: string;
  key: string;
  requiredHeaders: Record<string, string>;
  /** Campos del formulario firmado; null = subida con PUT. */
  formFields: Record<string, string> | null;
}

/** Contenido guardado de una guía (lo que el panel cambia del código). */
export interface HelpTopicContent {
  group: HelpTopic['group'];
  title: string;
  summary: string;
  steps: string[];
  links: { label: string; href: string }[];
  keywords: string | null;
  feature: TenantFeature | null;
}

/** Qué no ha encontrado el tenant en las guías. */
export const HELP_MISS_KINDS = ['search', 'route', 'assistant'] as const;
export type HelpMissKind = (typeof HELP_MISS_KINDS)[number];

export const HELP_MISS_LABELS: Record<HelpMissKind, string> = {
  search: 'Búsqueda en «Cómo funciona»',
  route: 'Pantalla sin guía',
  assistant: 'Pregunta al asistente',
};

/**
 * Texto de una búsqueda sin resultado, tal como se guarda: sin direcciones de
 * correo ni números largos (datos personales) y recortado. `null` si no queda
 * nada que valga la pena guardar.
 */
export function cleanHelpMissQuery(text: string): string | null {
  const cleaned = text
    .replace(/[^\s@]+@[^\s@]+/g, ' ')
    .replace(/\d{5,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned.length >= 2 ? cleaned : null;
}

export const ReportHelpMissSchema = z.object({
  kind: z.enum(HELP_MISS_KINDS),
  /** Lo buscado o la ruta de la pantalla (`/maintenance`). */
  query: z.string().max(200),
  /** `true` si quien lo envía pide expresamente que se escriba la guía. */
  requested: z.boolean().optional(),
});
export type ReportHelpMissInput = z.infer<typeof ReportHelpMissSchema>;

export interface AdminHelpMissDto {
  id: string;
  kind: HelpMissKind;
  query: string;
  count: number;
  requestedCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}
