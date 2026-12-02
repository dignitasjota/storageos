import { z } from 'zod';

import { AdClickIdsSchema } from '../communications/schemas';

import { isExternalHref, parseWebLink } from './content';

/**
 * Llamadas a la acción del blog del negocio: la que sale al final de todas las
 * entradas, la barra fija del móvil, el formulario corto de una entrada y lo
 * que cada entrada trae (visitas, clics, contactos y reservas).
 */

const ctaHref = z
  .string()
  .trim()
  .max(500)
  .refine((v) => !!parseWebLink(v) || isExternalHref(v), 'Destino no válido');

export const BlogEndCtaSchema = z.object({
  enabled: z.boolean(),
  title: z.string().trim().min(1, 'Obligatorio').max(120),
  text: z.string().trim().max(300),
  buttonLabel: z.string().trim().min(1, 'Obligatorio').max(60),
  href: ctaHref,
});
export type BlogEndCta = z.infer<typeof BlogEndCtaSchema>;

export const BlogSettingsSchema = z.object({
  endCta: BlogEndCtaSchema,
  /** Barra fija abajo en el móvil («Reservar» y WhatsApp) al bajar por la entrada. */
  mobileBar: z.boolean(),
});
export type BlogSettings = z.infer<typeof BlogSettingsSchema>;
export type BlogSettingsDto = BlogSettings;

export const DEFAULT_BLOG_SETTINGS: BlogSettings = {
  endCta: {
    enabled: true,
    title: '¿Necesitas un trastero?',
    text: 'Elige el tamaño y resérvalo online en unos minutos.',
    buttonLabel: 'Reserva online',
    href: 'web:reservar',
  },
  /** Barra fija del móvil: apagada hasta que el negocio la active (cambia el aspecto de su web). */
  mobileBar: false,
};

/** Ajustes guardados (jsonb) → ajustes completos; lo que falte o no valga, el de por defecto. */
export function parseBlogSettings(raw: unknown): BlogSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const end = BlogEndCtaSchema.safeParse({
    ...DEFAULT_BLOG_SETTINGS.endCta,
    ...((r.endCta && typeof r.endCta === 'object' ? r.endCta : {}) as object),
  });
  return {
    endCta: end.success ? end.data : DEFAULT_BLOG_SETTINGS.endCta,
    mobileBar: typeof r.mobileBar === 'boolean' ? r.mobileBar : DEFAULT_BLOG_SETTINGS.mobileBar,
  };
}

const PHONE_RE = /^\+?[\d\s().-]{9,30}$/;

/** Formulario corto de una entrada: teléfono o email (uno obligatorio). */
export const BlogLeadSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    phone: z
      .string()
      .trim()
      .regex(PHONE_RE, 'Teléfono no válido')
      .refine((v) => v.replace(/\D/g, '').length >= 9, 'Teléfono no válido')
      .optional()
      .or(z.literal('')),
    email: z.string().trim().toLowerCase().email().max(200).optional().or(z.literal('')),
    acceptPrivacy: z.literal(true),
    acceptsMarketing: z.boolean().optional(),
    /** Campo trampa contra robots: debe llegar vacío. */
    hp: z.string().max(0).optional().or(z.literal('')),
    utmSource: z.string().trim().max(120).optional(),
    utmMedium: z.string().trim().max(120).optional(),
    utmCampaign: z.string().trim().max(160).optional(),
    clickIds: AdClickIdsSchema.optional(),
  })
  .refine((v) => !!v.phone || !!v.email, {
    message: 'Escribe un teléfono o un email',
    path: ['phone'],
  });
export type BlogLeadInput = z.infer<typeof BlogLeadSchema>;

/** Lo que ha traído una entrada en un periodo. */
export interface BlogPostStatsDto {
  postId: string;
  slug: string;
  views: number;
  visitors: number;
  ctaClicks: number;
  contacts: number;
  bookings: number;
}

export interface BlogStatsDto {
  days: number;
  posts: BlogPostStatsDto[];
}

/** Cupón válido que se anuncia en una entrada (solo código y resumen del descuento). */
export interface PublicBlogCouponDto {
  code: string;
  summary: string;
}
