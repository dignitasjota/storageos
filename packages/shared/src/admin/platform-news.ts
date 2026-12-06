import { z } from 'zod';

/**
 * Baja única de las «novedades y ofertas» de TrasterOS, por dirección de
 * correo: cubre los anuncios comerciales, el resumen mensual de novedades y
 * los correos de retención y ofertas de extras. La activa el enlace de baja
 * (de los anuncios o del resumen), la queja de spam sobre cualquier correo de
 * la plataforma, el propio usuario en su perfil o el super admin.
 */
export const PLATFORM_NEWS_OPT_OUT_SOURCES = [
  'unsubscribe_link',
  'digest_link',
  'spam_complaint',
  'profile',
  'admin',
  'migrated',
] as const;
export type PlatformNewsOptOutSource = (typeof PLATFORM_NEWS_OPT_OUT_SOURCES)[number];

export const PLATFORM_NEWS_OPT_OUT_SOURCE_LABELS: Record<PlatformNewsOptOutSource, string> = {
  unsubscribe_link: 'Con el enlace de baja de un correo',
  digest_link: 'Con el enlace del resumen de novedades',
  spam_complaint: 'Marcó un correo de TrasterOS como spam',
  profile: 'Desde su perfil',
  admin: 'Desde el panel de administración',
  migrated: 'Baja anterior',
};

export function platformNewsOptOutSourceLabel(source: string): string {
  return (PLATFORM_NEWS_OPT_OUT_SOURCE_LABELS as Record<string, string>)[source] ?? source;
}

/** Estado de la baja de una dirección (null = recibe las novedades y ofertas). */
export interface PlatformNewsOptOutDto {
  optedOutAt: string;
  source: string;
  sourceLabel: string;
}

/** Estado en el perfil del usuario (Configuración → Perfil → Avisos). */
export interface MyPlatformNewsDto {
  /** Recibe las novedades y ofertas de TrasterOS en su dirección. */
  subscribed: boolean;
  optOut: PlatformNewsOptOutDto | null;
  /** La empresa ha apagado el resumen mensual para todo el equipo. */
  digestDisabledByTenant: boolean;
}

export const SetPlatformNewsSchema = z.object({ subscribed: z.boolean() }).strict();
export type SetPlatformNewsInput = z.infer<typeof SetPlatformNewsSchema>;

/** Qué cubre la baja, en una frase (perfil, ficha y páginas de baja). */
export const PLATFORM_NEWS_SCOPE_TEXT =
  'El resumen mensual de novedades, los anuncios con ofertas y los correos de seguimiento comercial de TrasterOS.';

/**
 * Enlace de baja que lleva el HTML de un correo comercial de la plataforma
 * (lo usa el reenvío desde «Correos enviados» para saber si es comercial y
 * volver a poner la baja de un clic, RFC 8058). Null si no lleva ninguno.
 */
export function platformUnsubscribeLinkIn(
  html: string,
): { kind: 'unsubscribe' | 'digest'; token: string } | null {
  const m = /\/(unsubscribe|baja-novedades)\/([A-Za-z0-9._~%-]+)/.exec(html);
  if (!m) return null;
  return { kind: m[1] === 'unsubscribe' ? 'unsubscribe' : 'digest', token: m[2]! };
}

/** Cabeceras de baja de un clic a partir de ese enlace. */
export function platformUnsubscribeHeaders(
  link: { kind: 'unsubscribe' | 'digest'; token: string },
  apiBaseUrl: string,
): Record<string, string> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const path =
    link.kind === 'unsubscribe'
      ? `/v1/public/unsubscribe/${link.token}`
      : `/v1/public/product-updates-digest/unsubscribe/${link.token}`;
  return {
    'List-Unsubscribe': `<${base}${path}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
