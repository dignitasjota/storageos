import { z } from 'zod';

import { AdClickIdsSchema, utmFields } from '../communications/schemas';

/**
 * Web «Premium»: el operador personaliza su web pública (`/s/<slug>`). En v1 elige
 * una PLANTILLA de diseño + edita el claim del hero + la sección «quiénes somos».
 * Feature `web_premium` (add-on). Sin la feature, se sirve la plantilla `default`
 * y los textos personalizados se ignoran.
 */

/** Plantillas de diseño disponibles para la web pública. */
export const WEB_TEMPLATES = [
  {
    value: 'default',
    label: 'Estándar',
    description: 'Diseño limpio centrado, la plantilla por defecto.',
  },
  {
    value: 'modern',
    label: 'Moderna',
    description: 'Hero a pantalla con color de marca y tarjetas de local.',
  },
  {
    value: 'industrial',
    label: 'Industrial',
    description: 'Estética sobria en tonos oscuros, tipografía marcada.',
  },
  {
    value: 'onepage',
    label: 'Una página (menú deslizante)',
    description:
      'Web de una sola página con menú superior (Trasteros, Espacios, Servicios, FAQ, Contacto) que se desliza a cada sección + acceso de clientes.',
  },
  {
    value: 'escaparate',
    label: 'Escaparate (multisección)',
    description:
      'Web corporativa multisección: hero, servicios, tus centros con foto, ventajas, opiniones, pasos y contacto. Con tu color, tus imágenes y tus textos.',
  },
  {
    value: 'corporate',
    label: 'Corporativa (quiénes somos + soluciones)',
    description:
      'Web corporativa completa al estilo de las grandes cadenas de self-storage: quiénes somos, servicios, soluciones por tipo de cliente (particulares, empresas, autónomos, ecommerce), tus centros, ventajas y opiniones.',
  },
  {
    value: 'onepagemovil',
    label: 'OnePageMovil (catálogo y reserva)',
    description:
      'Web de una página pensada para el móvil: portada con foto, ventajas, tus centros, carrusel de trasteros con precio, para qué lo necesitas, cómo funciona, opiniones con galería, preguntas, blog y contacto.',
  },
  {
    value: 'trstrom',
    label: 'Trstrom (trasteros por centro)',
    description:
      'Web de una página con barra de promoción, portada a dos columnas, ficha de cada centro con mapa y horario, trasteros por centro con disponibilidad («quedan pocos», «avísame»), pasos, calculadora, opiniones, preguntas, blog y contacto.',
  },
  {
    value: 'cabe',
    label: 'Cabe (urbana y minimalista)',
    description:
      'Web de una página de estilo urbano: barra de promoción, portada con insignias, ventajas, ficha de cada centro con mapa y horario, formatos S/M/L por centro con disponibilidad, pasos, calculadora, opiniones, preguntas, blog y contacto.',
  },
  {
    value: 'external',
    label: 'Web externa (ya tienes tu propia web)',
    description:
      'Sirve la web que ya tienes alojada en otro sitio, bajo tu dominio propio (requiere dominio propio verificado). No almacenamos tu contenido: solo la enrutamos.',
  },
] as const;

export type WebTemplateValue = (typeof WEB_TEMPLATES)[number]['value'];

/** ¿Es un valor de plantilla válido? (fallback a `default` si no). */
export function isWebTemplate(value: string): value is WebTemplateValue {
  return WEB_TEMPLATES.some((t) => t.value === value);
}

const optionalWebText = (max: number) => z.string().trim().max(max).optional().or(z.literal(''));

/** Secciones activables de la web pública (v2). */
export const WebSectionsSchema = z.object({
  /** Muestra testimonios (reseñas NPS ≥ 9 con comentario). */
  testimonials: z.boolean().default(false),
  /** Muestra las preguntas frecuentes publicadas (centro de ayuda). */
  faq: z.boolean().default(false),
  /** Muestra un formulario de contacto que crea un lead. */
  contact: z.boolean().default(false),
});
export type WebSections = z.infer<typeof WebSectionsSchema>;

/** Parseo defensivo del jsonb `web_sections` (tolera `{}`). */
export function parseWebSections(raw: unknown): WebSections {
  const parsed = WebSectionsSchema.safeParse(raw);
  return parsed.success ? parsed.data : { testimonials: false, faq: false, contact: false };
}

/**
 * Contenido editable de las secciones de las plantillas premium multisección
 * (`onepage`/`escaparate`). Cada campo es opcional: si el tenant no lo define, la
 * plantilla usa sus textos por defecto. Un item con `title` vacío se omite.
 */
export const WebContentItemSchema = z.object({
  title: z.string().trim().max(80),
  text: z.string().trim().max(240).optional().or(z.literal('')),
});
export type WebContentItem = z.infer<typeof WebContentItemSchema>;

export const WebContentSchema = z.object({
  /** Subtítulo bajo el titular del hero. */
  heroSubtitle: optionalWebText(200),
  /** Tarjetas de «Servicios» (título + descripción). */
  services: z.array(WebContentItemSchema).max(6).optional(),
  /** Etiquetas de «Ventajas» (solo texto). */
  advantages: z.array(z.string().trim().max(48)).max(8).optional(),
  /** Pasos de «Cómo contratar» (título + descripción). */
  steps: z.array(WebContentItemSchema).max(4).optional(),
});
export type WebContent = z.infer<typeof WebContentSchema>;

/** Parseo defensivo del jsonb `web_content` (tolera `{}`/null). */
export function parseWebContent(raw: unknown): WebContent {
  const parsed = WebContentSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

/**
 * Título y descripción que ven Google y los anuncios en la portada, `/precios`
 * y `/contacto` (dominio propio). Vacío = se generan solos con el nombre de la
 * empresa y la ciudad. Google corta hacia los 60 caracteres del título y los
 * 160 de la descripción.
 */
export const WebSeoSchema = z.object({
  homeTitle: optionalWebText(70),
  homeDescription: optionalWebText(200),
  pricesTitle: optionalWebText(70),
  pricesDescription: optionalWebText(200),
  contactTitle: optionalWebText(70),
  contactDescription: optionalWebText(200),
  /** Perfiles del negocio en Internet (Google, redes…): una dirección https por línea. */
  profileUrls: optionalWebText(1200),
});
export type WebSeo = z.infer<typeof WebSeoSchema>;

/** Cuántos perfiles se admiten (más no aportan y alargan el JSON-LD). */
export const WEB_PROFILE_URLS_MAX = 8;

/**
 * Las direcciones https de un texto (una por línea, o separadas por espacios o
 * comas), sin repetir ni datos de acceso. Lo que no es https se descarta.
 */
export function webProfileUrls(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(/[\s,]+/)) {
    const value = part.trim();
    if (!/^https:\/\/[^\s/@]+(\/\S*)?$/i.test(value)) continue;
    if (!out.includes(value)) out.push(value);
    if (out.length >= WEB_PROFILE_URLS_MAX) break;
  }
  return out;
}

/** Parseo defensivo del jsonb `web_seo`; los campos vacíos se quitan. */
export function parseWebSeo(raw: unknown): WebSeo {
  const parsed = WebSeoSchema.safeParse(raw ?? {});
  if (!parsed.success) return {};
  const out: WebSeo = {};
  for (const [k, v] of Object.entries(parsed.data)) {
    if (typeof v === 'string' && v.trim()) out[k as keyof WebSeo] = v.trim();
  }
  // Solo direcciones https válidas, una por línea.
  if (out.profileUrls) {
    const urls = webProfileUrls(out.profileUrls);
    if (urls.length > 0) out.profileUrls = urls.join('\n');
    else delete out.profileUrls;
  }
  return out;
}

export const UpdateWebSettingsSchema = z
  .object({
    // Derivado de `WEB_TEMPLATES` (no duplicar la lista a mano aquí: ya causó
    // un bug real — una plantilla nueva pasaba el guard del frontend pero el
    // backend la rechazaba con 400 por no estar en este enum).
    template: z
      .enum(WEB_TEMPLATES.map((t) => t.value) as [WebTemplateValue, ...WebTemplateValue[]])
      .optional(),
    headline: optionalWebText(160),
    about: optionalWebText(2000),
    sections: WebSectionsSchema.partial().optional(),
    content: WebContentSchema.partial().optional(),
    /** Campos SEO a cambiar (`''` = volver al generado). */
    seo: WebSeoSchema.optional(),
    /**
     * URL donde el tenant ya aloja su propia web (plantilla `external`). Validación
     * de formato básica aquí; la validación fuerte (https, no IP privada/loopback,
     * no nuestro propio dominio) va en el backend (`parseExternalSiteUrl` +
     * resolución DNS). `''` = borrarla.
     */
    externalSiteUrl: z.string().trim().max(2000).url().optional().or(z.literal('')),
  })
  .refine((v) => Object.values(v).some((f) => f !== undefined), {
    message: 'Debes enviar al menos un campo',
  });
export type UpdateWebSettingsInput = z.infer<typeof UpdateWebSettingsSchema>;

export interface WebSettingsResponse {
  template: WebTemplateValue;
  /** Claim del hero (null = texto por defecto). */
  headline: string | null;
  /** Sección «quiénes somos» (null = oculta). */
  about: string | null;
  sections: WebSections;
  /** Copy editable de las secciones (vacío = textos por defecto de la plantilla). */
  content: WebContent;
  /** URL de la web externa del tenant (plantilla `external`), o null. */
  externalSiteUrl: string | null;
  /** Títulos y descripciones para Google (solo los rellenos). */
  seo: WebSeo;
  /** Foto de la entrada para la portada, o null (la primera foto del local). */
  heroImageUrl: string | null;
  /** Foto del interior para el fondo difuminado de la portada, o null (sin fondo). */
  heroBackgroundUrl: string | null;
}

/**
 * Fotos de la portada de la web pública: `image` = la entrada del local (a la
 * derecha del titular) y `background` = el interior, difuminado detrás.
 */
export const WEB_HERO_SLOTS = ['image', 'background'] as const;
export type WebHeroSlot = (typeof WEB_HERO_SLOTS)[number];
/** Sin SVG: se sirve desde el dominio de ficheros, que comparte sitio con la app. */
export const WEB_HERO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const WEB_HERO_MAX_BYTES = 5 * 1024 * 1024;
export const RequestWebHeroUploadSchema = z.object({
  slot: z.enum(WEB_HERO_SLOTS),
  mimeType: z.enum(WEB_HERO_MIME_TYPES),
});
export type RequestWebHeroUploadInput = z.infer<typeof RequestWebHeroUploadSchema>;
/** `key: null` quita la foto (vuelve la portada de siempre). */
export const SetWebHeroImageSchema = z.object({
  slot: z.enum(WEB_HERO_SLOTS),
  key: z.string().min(1).max(300).nullable(),
});
export type SetWebHeroImageInput = z.infer<typeof SetWebHeroImageSchema>;
/** URL firmada para subir una foto de la portada directo al bucket público. */
export interface WebHeroUploadDto {
  uploadUrl: string;
  key: string;
  requiredHeaders: Record<string, string>;
  /** Campos del formulario firmado; null = subida con PUT. */
  formFields: Record<string, string> | null;
}

/** Envío del formulario de contacto de la web pública → crea un lead. */
export const PublicContactSchema = z.object({
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().max(120).optional().or(z.literal('')),
  email: z.string().trim().toLowerCase().email(),
  phone: z.string().trim().max(40).optional().or(z.literal('')),
  message: z.string().trim().max(2000).optional().or(z.literal('')),
  /** Casilla opcional: acepta recibir comunicaciones comerciales. */
  acceptsMarketing: z.boolean().optional(),
  /** Honeypot anti-bot: debe llegar vacío. */
  hp: z.string().max(0).optional().or(z.literal('')),
  /** De dónde vino el visitante (Instagram, un anuncio…). */
  ...utmFields,
  clickIds: AdClickIdsSchema.optional(),
});
export type PublicContactInput = z.infer<typeof PublicContactSchema>;
