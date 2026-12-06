import { z } from 'zod';

import { UserRoles, type UserRole } from '../auth/enums';
import { TenantFeatures, type TenantFeature } from '../features';

/** «Novedades» de la plataforma que se publican en el panel de los tenants. */
export const ProductUpdateCategoryEnum = z.enum(['new', 'improvement', 'fix']);
export type ProductUpdateCategory = z.infer<typeof ProductUpdateCategoryEnum>;

export const PRODUCT_UPDATE_CATEGORY_LABELS: Record<ProductUpdateCategory, string> = {
  new: 'Nuevo',
  improvement: 'Mejora',
  fix: 'Corrección',
};

export const UpsertProductUpdateSchema = z.object({
  title: z.string().trim().min(3).max(140),
  body: z.string().trim().min(3).max(10_000),
  category: ProductUpdateCategoryEnum.default('new'),
  feature: z.enum(TenantFeatures).nullable().optional(),
  /** Ruta del panel del tenant (empieza por «/»). */
  link: z
    .string()
    .trim()
    .max(200)
    .regex(/^\/(?!\/)[A-Za-z0-9/_?=&.#-]*$/, 'Debe ser una ruta del panel, p. ej. /settings/web')
    .nullable()
    .optional(),
  /** true = publicar (ahora o en `publishAt`); false = dejar en borrador. */
  published: z.boolean().default(false),
  /** Publicar más adelante (ISO). Sin ella, ahora. */
  publishAt: z.string().datetime({ offset: true }).nullable().optional(),
  /** Se enseña en un aviso al entrar al panel. */
  highlighted: z.boolean().default(false),
  /** Captura ya subida (`POST /admin/product-updates/image-upload-url`); null la quita. */
  imageKey: z.string().max(500).nullable().optional(),
  /** Solo para estos planes (slugs); vacío = todos. */
  targetPlans: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(60)
        .regex(/^[a-z0-9-]+$/),
    )
    .max(20)
    .default([]),
  /** Solo para estos roles; vacío = todos. */
  targetRoles: z.array(z.enum(UserRoles)).max(UserRoles.length).default([]),
});
export type UpsertProductUpdateInput = z.infer<typeof UpsertProductUpdateSchema>;

/** Vista del super admin. */
export interface AdminProductUpdateDto {
  id: string;
  title: string;
  body: string;
  category: ProductUpdateCategory;
  feature: TenantFeature | null;
  link: string | null;
  publishedAt: string | null;
  /** Publicada con fecha futura: aún no la ve nadie. */
  scheduled: boolean;
  /**
   * Ya la han podido ver los tenants alguna vez (aunque ahora esté
   * despublicada): al volver a publicarla conserva su fecha y no se puede
   * programar.
   */
  wentLive: boolean;
  highlighted: boolean;
  imageUrl: string | null;
  /** Usuarios de los tenants que han abierto «Novedades» desde que se publicó. */
  seenBy: number;
  /** «¿Te ha sido útil?»: cuántos 👍 y 👎. */
  helpfulUp: number;
  helpfulDown: number;
  /** Planes (slugs) y roles a los que va dirigida; vacíos = a todos. */
  targetPlans: string[];
  targetRoles: UserRole[];
  authorName: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Vista del tenant. */
export interface ProductUpdateDto {
  id: string;
  title: string;
  body: string;
  category: ProductUpdateCategory;
  feature: TenantFeature | null;
  /** El tenant tiene la funcionalidad relacionada (plan o extra). null si no hay. */
  featureIncluded: boolean | null;
  link: string | null;
  publishedAt: string;
  highlighted: boolean;
  imageUrl: string | null;
  /** Publicada después de la última vez que el usuario abrió «Novedades». */
  unread: boolean;
  /** «¿Te ha sido útil?» del usuario (null = sin responder). */
  myReaction: ProductUpdateReaction | null;
  /**
   * Prueba gratis que el negocio puede activar desde la novedad: hay un extra
   * activo que da la función, no la tiene y nunca lo ha probado. Solo la puede
   * activar quien gestiona la suscripción (`billing:configure`).
   */
  trialOffer: ProductUpdateTrialOfferDto | null;
}

export interface ProductUpdateTrialOfferDto {
  addonId: string;
  addonName: string;
  days: number;
}

/** Días de la prueba gratis de un extra activada desde una novedad. */
export const SELF_ADDON_TRIAL_DAYS = 14;

/** Resultado de activar la prueba gratis de un extra. */
export interface SelfAddonTrialResultDto {
  feature: TenantFeature;
  expiresAt: string;
}

// --- «¿Te ha sido útil?» ---

export const ProductUpdateReactionEnum = z.enum(['up', 'down']);
export type ProductUpdateReaction = z.infer<typeof ProductUpdateReactionEnum>;

/** null quita la reacción. */
export const SetProductUpdateReactionSchema = z.object({
  value: ProductUpdateReactionEnum.nullable(),
});
export type SetProductUpdateReactionInput = z.infer<typeof SetProductUpdateReactionSchema>;

// --- Novedades dirigidas ---

export const PRODUCT_UPDATE_ROLE_LABELS: Record<UserRole, string> = {
  owner: 'Propietario',
  manager: 'Gestor',
  staff: 'Personal',
  readonly: 'Solo lectura',
};

/** ¿Le toca a un usuario con este plan y este rol? (vacío = a todos). */
export function productUpdateTargets(
  update: { targetPlans: readonly string[]; targetRoles: readonly string[] },
  planSlug: string | null,
  role: string,
): boolean {
  const planOk =
    update.targetPlans.length === 0 || (planSlug != null && update.targetPlans.includes(planSlug));
  const roleOk = update.targetRoles.length === 0 || update.targetRoles.includes(role);
  return planOk && roleOk;
}

// --- Filtros de la página de Novedades ---

/** Valor del tipo en la dirección (`?tipo=`), en español. */
export const PRODUCT_UPDATE_CATEGORY_SLUGS: Record<ProductUpdateCategory, string> = {
  new: 'novedad',
  improvement: 'mejora',
  fix: 'correccion',
};

export function productUpdateCategoryFromSlug(
  slug: string | null | undefined,
): ProductUpdateCategory | null {
  if (!slug) return null;
  const entry = (
    Object.entries(PRODUCT_UPDATE_CATEGORY_SLUGS) as Array<[ProductUpdateCategory, string]>
  ).find(([, v]) => v === slug);
  return entry ? entry[0] : null;
}

// --- Resumen mensual por correo ---

/** Resultado de enviar el resumen mensual de novedades. */
export interface ProductUpdatesDigestResultDto {
  /** Mes resumido (AAAA-MM). */
  month: string;
  /** El mes en palabras («noviembre de 2026»). */
  monthLabel: string;
  /** Novedades publicadas ese mes. */
  updates: number;
  /** Correos encolados. */
  sent: number;
  /**
   * Usuarios que no lo reciben aunque les tocaba: dirección bloqueada (rebote
   * o queja) u otra cuenta con el mismo email que ya lo recibe.
   */
  skipped: number;
}

/** Enlace de baja del resumen (página pública). */
export interface ProductUpdatesDigestUnsubscribeDto {
  /** Email enmascarado. */
  email: string;
  unsubscribed: boolean;
}

// --- Captura ---

/** Tipos admitidos para la captura de una novedad (sin SVG: se sirve desde el dominio de ficheros). */
export const PRODUCT_UPDATE_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
/** Tamaño máximo de la captura (el mismo que se comprueba al guardar). */
export const PRODUCT_UPDATE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const RequestProductUpdateImageUploadSchema = z.object({
  mimeType: z.enum(PRODUCT_UPDATE_IMAGE_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(PRODUCT_UPDATE_IMAGE_MAX_BYTES, {
    message: 'La captura no puede pasar de 5 MB.',
  }),
});
export type RequestProductUpdateImageUploadInput = z.infer<
  typeof RequestProductUpdateImageUploadSchema
>;

// --- Publicación y programación ---

/**
 * Margen para una fecha de publicación «de ahora» que llega con unos segundos
 * de retraso (el formulario tarda en enviarse): hasta aquí cuenta como ahora;
 * más atrás, es programar en el pasado.
 */
export const PRODUCT_UPDATE_PAST_TOLERANCE_MS = 2 * 60_000;

export type ProductUpdatePublicationPlan =
  | { ok: true; publishedAt: Date | null; firstPublishedAt: Date | null }
  | { ok: false; code: 'publish_at_in_past' | 'already_published'; message: string };

/**
 * Fechas de una novedad al guardarla.
 *
 * - Ya la vieron los tenants alguna vez (`firstPublishedAt` pasado): volver a
 *   publicarla conserva esa fecha (corregir una errata o despublicar y
 *   republicar no la saca como nueva) y no se puede programar.
 * - No ha salido nunca: se publica ahora o en `publishAt` (futura); una fecha
 *   pasada se rechaza y la pantalla ofrece «Publicar ahora».
 * - Despublicar una que no ha salido (programada) borra su primera fecha: si
 *   se publica más tarde, sale con la fecha de ese momento.
 */
export function planProductUpdatePublication(args: {
  published: boolean;
  publishAt: Date | null;
  now: Date;
  current?: { publishedAt: Date | null; firstPublishedAt: Date | null } | null;
}): ProductUpdatePublicationPlan {
  const { now } = args;
  const first = args.current ? (args.current.firstPublishedAt ?? args.current.publishedAt) : null;
  const wentLive = first != null && first <= now;
  if (!args.published) {
    return { ok: true, publishedAt: null, firstPublishedAt: wentLive ? first : null };
  }
  if (wentLive) {
    if (args.publishAt && args.publishAt.getTime() > now.getTime()) {
      return {
        ok: false,
        code: 'already_published',
        message:
          'Esta novedad ya la vieron los tenants: al volver a publicarla conserva su fecha y no se puede programar.',
      };
    }
    return { ok: true, publishedAt: first, firstPublishedAt: first };
  }
  if (args.publishAt) {
    const diff = args.publishAt.getTime() - now.getTime();
    if (diff < -PRODUCT_UPDATE_PAST_TOLERANCE_MS) {
      return {
        ok: false,
        code: 'publish_at_in_past',
        message: 'La fecha de publicación ya ha pasado: publícala ahora o elige una fecha futura.',
      };
    }
    const at = diff > 0 ? args.publishAt : now;
    return { ok: true, publishedAt: at, firstPublishedAt: at };
  }
  return { ok: true, publishedAt: now, firstPublishedAt: now };
}

/** ¿Ya la han visto los tenants alguna vez? */
export function productUpdateWentLive(
  row: { publishedAt: Date | null; firstPublishedAt: Date | null },
  now: Date,
): boolean {
  const first = row.firstPublishedAt ?? row.publishedAt;
  return first != null && first <= now;
}

// --- Extracto para el correo ---

/**
 * El texto de una novedad (Markdown) en una línea de texto plano para el
 * resumen por correo: sin imágenes, tablas, citas, código ni marcas de
 * énfasis; los enlaces se quedan con su texto.
 */
export function productUpdateExcerpt(markdown: string, max = 220): string {
  const lines = markdown
    .replace(/\r\n/g, '\n')
    // Bloques de código: fuera.
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line))
    .map((line) =>
      line
        // Filas de tabla: celdas separadas por « · ».
        .replace(/^\s*\|(.*)\|\s*$/, (_m, cells: string) =>
          cells
            .split('|')
            .map((c) => c.trim())
            .filter(Boolean)
            .join(' · '),
        )
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s{0,3}>\s?/, '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/^\s*\[\[\s*boton\s*:\s*([^|\]]+?)\s*\|[^\]]*\]\]\s*$/i, '$1'),
    );
  const plain = lines
    .join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain;
}
