import { areaPagePath } from '@storageos/shared';

import { FRAMED_TEMPLATES } from '../framed-template-names';
import { webUrl } from '../site-url';

import type { AbstractIntlMessages } from 'next-intl';

/**
 * i18n de la web pública del tenant — AISLADO del `next-intl` global de la
 * app (`src/lib/i18n/request.ts`, fijo a `es-ES` para panel/portal). Aquí el
 * locale lo elige el VISITANTE anónimo vía la URL (`/s/[slug]` = español,
 * `/s/[slug]/l/[locale]` = otros idiomas — ver `[locale]/page.tsx`), no hay
 * sesión ni cookie de por medio.
 *
 * Alcance: solo se traduce el CHROME estático (botones, etiquetas,
 * cabeceras). El contenido que escribe el propio tenant (webHeadline,
 * webAbout, testimonios, preguntas/respuestas de FAQ, nombres/direcciones de
 * local) es texto libre en español y NO se traduce automáticamente — no hay
 * forma fiable de hacerlo sin una API de traducción de pago.
 */
export type PublicWebLocale = 'es' | 'en';
export const PUBLIC_WEB_LOCALES: PublicWebLocale[] = ['es', 'en'];
export const DEFAULT_PUBLIC_WEB_LOCALE: PublicWebLocale = 'es';

/** Segmento reservado para las rutas de idioma (`/s/[slug]/l/[locale]`). */
export const PUBLIC_WEB_LOCALE_SEGMENT = 'l';

export function isPublicWebLocale(value: string): value is PublicWebLocale {
  return (PUBLIC_WEB_LOCALES as string[]).includes(value);
}

/** Locale de `Intl`/`toLocaleString` para formatear precios según el idioma (la moneda sigue siendo EUR). */
export function intlLocaleFor(locale: PublicWebLocale): string {
  return locale === 'en' ? 'en-GB' : 'es-ES';
}

export async function getPublicWebMessages(locale: PublicWebLocale): Promise<AbstractIntlMessages> {
  const messages = locale === 'en' ? await import('./en.json') : await import('./es.json');
  return messages.default as unknown as AbstractIntlMessages;
}

/**
 * Textos propios de las plantillas con marco propio: solo los usa su plantilla
 * (`<plantilla>-template.tsx`). Las plantillas Estándar, Moderna e Industrial
 * comparten `templates.tsx` y sus textos van siempre.
 */
const TEMPLATE_NAMESPACES = FRAMED_TEMPLATES;

/** Textos de la reserva y la firma: esas páginas cargan el catálogo entero. */
const FUNNEL_NAMESPACES = ['book', 'sign', 'funnel'] as const;

/** Página de la web del negocio (para saber qué textos de página hacen falta). */
export type PublicWebPageKind = 'site' | 'section' | 'promo';

/**
 * Lo que viaja al navegador en una página de la web del negocio (SEO web M5).
 * El catálogo va entero en el HTML (`NextIntlClientProvider`), así que se
 * quitan los textos que esa página no puede usar: los de las otras plantillas
 * con marco propio, los de la reserva y la firma, y los de `/precios` y
 * `/contacto` o de las landings de promoción fuera de esas páginas. Lo que se
 * traduce en el servidor usa el catálogo entero, no este.
 */
export function publicWebClientMessages(
  messages: AbstractIntlMessages,
  template: string | null | undefined,
  page: PublicWebPageKind = 'site',
): AbstractIntlMessages {
  const rest: AbstractIntlMessages = { ...messages };
  delete rest.offlinePayment;
  const publicWeb = { ...(rest.publicWeb as Record<string, unknown> | undefined) };
  for (const ns of TEMPLATE_NAMESPACES) if (ns !== template) delete publicWeb[ns];
  for (const ns of FUNNEL_NAMESPACES) delete publicWeb[ns];
  if (page !== 'section') {
    delete publicWeb.pricesPage;
    delete publicWeb.contactPage;
  }
  if (page !== 'promo') delete publicWeb.promoLanding;
  // La página 404 del negocio se traduce entera en el servidor.
  delete publicWeb.notFound;
  return { ...rest, publicWeb } as AbstractIntlMessages;
}

/**
 * URL del flujo de reserva de un tenant, respetando el idioma del visitante
 * (`tenantWebAddress`, shared): con su web en un host (dominio propio
 * verificado o subdominio) va a `https://<host>/reservar[/<local>]`, absoluta
 * para que funcione también desde otra página; si no, a `/book/<slug>`.
 *
 * `customDomain` es el host por el que se sirve su web (dominio propio o
 * subdominio: los datos de la página ya lo traen así), o null.
 *
 * `params.facilityId`/`unitTypeId` (opcionales) preseleccionan la elección
 * que el visitante ya hizo en la calculadora, la ficha de un local o el
 * listado — evita que tenga que repetirla en el formulario de reserva. En su
 * web el local va en la ruta (`facilitySlug`) y solo si no tiene slug público
 * se pasa por `facilityId`.
 */
export function bookHref(
  tenantSlug: string,
  locale: PublicWebLocale,
  params?: {
    facilityId?: string;
    facilitySlug?: string | null;
    unitTypeId?: string;
    /** m² del tamaño elegido (un tipo puede tener trasteros de distintos m²). */
    areaM2?: number | null;
    waitlist?: boolean;
    /** Cupón ya aplicado y meses del primer pago (landings de promoción). */
    coupon?: string;
    months?: number;
    /** Variables de seguimiento que llegan a la reserva (`utm_source`…). */
    utm?: Record<string, string>;
  },
  customDomain?: string | null,
): string {
  const { areaM2, ...rest } = params ?? {};
  return webUrl(
    tenantSlug,
    customDomain,
    { kind: 'book', ...rest, ...(areaM2 ? { areaM2 } : {}) },
    locale,
  ).href;
}

/** Lo mínimo de la web del tenant que necesita `bookHrefFor`. */
export interface BookSite {
  tenantSlug: string;
  customDomain: string | null;
  facilities: { id: string; publicSlug: string | null }[];
}

/**
 * `bookHref` con el host y el slug público del local sacados de los datos de la
 * web: en su web da `/reservar/<centro>`.
 */
export function bookHrefFor(
  site: BookSite,
  locale: PublicWebLocale,
  params?: {
    facilityId?: string;
    unitTypeId?: string;
    areaM2?: number | null;
    waitlist?: boolean;
    coupon?: string;
    months?: number;
    utm?: Record<string, string>;
  },
): string {
  const facilitySlug = params?.facilityId
    ? (site.facilities.find((f) => f.id === params.facilityId)?.publicSlug ?? null)
    : null;
  return bookHref(site.tenantSlug, locale, { ...params, facilitySlug }, site.customDomain);
}

/**
 * URL de la página de firma de un contrato, respetando el idioma actual del
 * visitante — mismo patrón que `bookHref`.
 */
export function signHref(token: string, locale: PublicWebLocale): string {
  const encoded = encodeURIComponent(token);
  return locale === DEFAULT_PUBLIC_WEB_LOCALE
    ? `/sign/${encoded}`
    : `/sign/${encoded}/${PUBLIC_WEB_LOCALE_SEGMENT}/${locale}`;
}

/**
 * Portada de la web del tenant en el idioma actual (`tenantWebAddress`):
 * `https://<host>/` con su web en un host (dominio propio o subdominio), si no
 * `/s/<slug>`.
 */
export function landingHref(
  tenantSlug: string,
  locale: PublicWebLocale,
  customDomain?: string | null,
): string {
  return webUrl(tenantSlug, customDomain, { kind: 'home' }, locale).href;
}

/** Listado del blog del tenant (ver `landingHref`). */
export function blogHref(
  tenantSlug: string,
  locale: PublicWebLocale,
  customDomain?: string | null,
): string {
  return webUrl(tenantSlug, customDomain, { kind: 'blog' }, locale).href;
}

/** Entrada del blog del tenant (ver `landingHref`). */
export function blogPostHref(
  tenantSlug: string,
  postSlug: string,
  locale: PublicWebLocale,
  customDomain?: string | null,
): string {
  return webUrl(tenantSlug, customDomain, { kind: 'post', slug: postSlug }, locale).href;
}

/**
 * Página de un segmento de la web del tenant por su dirección (ficha de un
 * local, página de ciudad o de zona), sin más cálculo. Para enlazar la página
 * pública de un local (la de su ciudad si la sustituye, D1), `facilityPageHref`.
 */
export function facilityHref(
  tenantSlug: string,
  facilitySlug: string,
  locale: PublicWebLocale,
  customDomain?: string | null,
): string {
  return webUrl(tenantSlug, customDomain, { kind: 'page', slug: facilitySlug }, locale).href;
}

/** Página legal de la web del tenant (aviso legal, privacidad, cookies, condiciones). */
export function legalHref(
  tenantSlug: string,
  doc: 'aviso-legal' | 'privacidad' | 'cookies' | 'condiciones-contratacion',
  customDomain?: string | null,
): string {
  return webUrl(tenantSlug, customDomain, { kind: 'legal', doc }).href;
}

/** Página de una ciudad (`/trasteros-en-<ciudad>`), con el idioma y el host. */
export function cityPageHref(
  tenantSlug: string,
  citySlug: string,
  locale: PublicWebLocale,
  customDomain?: string | null,
): string {
  return facilityHref(tenantSlug, areaPagePath(citySlug), locale, customDomain);
}
