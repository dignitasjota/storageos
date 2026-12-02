import { z } from 'zod';

import { CITY_PAGE_PREFIX, citySlug } from './city-pages';
import { fillSeoVariables, type SeoTextVariables } from './seo-variables';

/**
 * Páginas de zona de la web del tenant (`/trasteros-en-<zona>`).
 *
 * - **Ciudad**: una por cada ciudad con locales. El tenant puede ponerle texto
 *   propio (introducción, zonas cercanas, preguntas, título para Google).
 *   Con un solo local en toda la empresa la página lleva a la portada; con un
 *   solo local en esa ciudad, la página de la ciudad muestra la ficha completa
 *   del local y la ficha redirige a ella: así no hay dos páginas iguales
 *   compitiendo en Google y queda la dirección con la búsqueda
 *   («trasteros en Valencia»).
 * - **Zona cercana**: un pueblo sin local («trasteros en Paterna»), con el
 *   local más cercano. Solo se indexa con texto propio suficiente: una página
 *   que solo cambia el nombre del pueblo perjudica a toda la web.
 */
export const AREA_PAGE_MIN_WORDS = 120;
/** Por debajo, el panel avisa de que la página de la ciudad no tiene texto propio. */
export const AREA_PAGE_CITY_MIN_WORDS = 60;
export const MAX_NEARBY_AREA_PAGES = 10;
/** Título principal (H1) propio de una página de zona o ciudad (SEO web F5). */
export const AREA_PAGE_H1_MAX = 90;

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const AreaPageFaqSchema = z.object({
  question: z.string().trim().min(3).max(200),
  answer: z.string().trim().min(3).max(1500),
});
export type AreaPageFaq = z.infer<typeof AreaPageFaqSchema>;

const AreaPageFields = z.object({
  name: z.string().trim().min(2).max(80),
  /** Lo que va tras `trasteros-en-`. Vacío = a partir del nombre. */
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Solo letras sin tildes, números y guiones')
    .max(80)
    .optional(),
  facilityIds: z.array(z.string().uuid()).max(20),
  nearestNote: optionalText(200),
  intro: optionalText(4000),
  nearbyAreas: z.array(z.string().trim().min(2).max(60)).max(15),
  faqs: z.array(AreaPageFaqSchema).max(8),
  seoTitle: optionalText(70),
  seoDescription: optionalText(200),
  /** Título principal de la página (H1). Vacío = el generado («Trasteros en X»). */
  h1: optionalText(AREA_PAGE_H1_MAX),
  isPublished: z.boolean(),
});

export const CreateAreaPageSchema = AreaPageFields.extend({
  facilityIds: AreaPageFields.shape.facilityIds.default([]),
  nearbyAreas: AreaPageFields.shape.nearbyAreas.default([]),
  faqs: AreaPageFields.shape.faqs.default([]),
  isPublished: AreaPageFields.shape.isPublished.default(true),
});
export type CreateAreaPageInput = z.infer<typeof CreateAreaPageSchema>;

/** Un campo que no se envía no cambia. */
export const UpdateAreaPageSchema = AreaPageFields.partial();
export type UpdateAreaPageInput = z.infer<typeof UpdateAreaPageSchema>;

/** Contenido publicado de una página de zona (va en la web pública). */
export interface PublicAreaPageContentDto {
  slug: string;
  name: string;
  facilityIds: string[];
  nearestNote: string | null;
  intro: string | null;
  nearbyAreas: string[];
  faqs: AreaPageFaq[];
  seoTitle: string | null;
  seoDescription: string | null;
  /** H1 propio (puede llevar variables de dato real), o null = el generado. */
  h1?: string | null;
}

export type AreaPageKind = 'city' | 'nearby';

/** A dónde lleva la dirección en vez de mostrar una página propia. */
export type AreaPageRedirect = { to: 'home' };

export interface ResolvedAreaPage<T> {
  slug: string;
  name: string;
  kind: AreaPageKind;
  facilities: T[];
  content: PublicAreaPageContentDto | null;
  redirect: AreaPageRedirect | null;
  /**
   * Único local de la ciudad: la página muestra su ficha completa y la ficha
   * del local redirige aquí.
   */
  soleFacility: T | null;
  /** Se muestra y se indexa (va al sitemap). */
  indexable: boolean;
}

/** Palabras de un texto (para exigir texto propio). */
export function wordCount(text: string | null | undefined): number {
  return text ? text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length : 0;
}

/** Dirección de la página: `trasteros-en-<slug>`. */
export function areaPagePath(slug: string): string {
  return `${CITY_PAGE_PREFIX}${slug}`;
}

/** Slug de una página a partir de su nombre o del slug elegido. */
export function areaPageSlug(input: { name: string; slug?: string | null | undefined }): string {
  return input.slug?.trim() ? input.slug.trim().toLowerCase() : citySlug(input.name);
}

/**
 * Todas las páginas de zona del tenant: una por ciudad con locales y las de
 * zona cercana publicadas (con algún local que mostrar). `contents` son solo
 * las publicadas.
 */
export interface ResolveAreaPagesOptions {
  /**
   * SEO web D1: con un solo local en toda la empresa, la página de su ciudad es
   * la página con reserva (no redirige a la portada) y la ficha del local pasa
   * a redirigir a ella. Por defecto `false`: el comportamiento de siempre.
   */
  cityPageForSingleFacility?: boolean | undefined;
}

export function resolveAreaPages<
  T extends { id: string; city: string | null; publicSlug: string | null },
>(
  facilities: T[],
  contents: PublicAreaPageContentDto[],
  options: ResolveAreaPagesOptions = {},
): ResolvedAreaPage<T>[] {
  const singleCityPage = options.cityPageForSingleFacility === true;
  const byCity = new Map<string, { name: string; facilities: T[] }>();
  for (const f of facilities) {
    const name = f.city?.trim();
    if (!name) continue;
    const slug = citySlug(name);
    if (!slug) continue;
    const group = byCity.get(slug) ?? { name, facilities: [] };
    group.facilities.push(f);
    byCity.set(slug, group);
  }

  const cities: ResolvedAreaPage<T>[] = [...byCity.entries()].map(([slug, group]) => {
    const only = group.facilities[0];
    // Un solo local: a la portada, salvo que el negocio tenga su página de ciudad (D1).
    const redirect: AreaPageRedirect | null =
      facilities.length === 1 && !singleCityPage ? { to: 'home' } : null;
    return {
      slug,
      name: group.name,
      kind: 'city',
      facilities: group.facilities,
      content: contents.find((c) => c.slug === slug) ?? null,
      redirect,
      soleFacility: !redirect && group.facilities.length === 1 && only?.publicSlug ? only : null,
      indexable: redirect == null,
    };
  });

  const nearby: ResolvedAreaPage<T>[] = [];
  for (const c of contents) {
    if (byCity.has(c.slug) || nearby.length >= MAX_NEARBY_AREA_PAGES) continue;
    const shown = facilities.filter((f) => c.facilityIds.includes(f.id));
    if (shown.length === 0) continue;
    nearby.push({
      slug: c.slug,
      name: c.name,
      kind: 'nearby',
      facilities: shown,
      content: c,
      redirect: null,
      soleFacility: null,
      indexable: wordCount(c.intro) >= AREA_PAGE_MIN_WORDS,
    });
  }

  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'es');
  return [...cities.sort(byName), ...nearby.sort(byName)];
}

/** Página de la ciudad que sustituye a la ficha del local (la ficha redirige a ella). */
export function cityPageReplacingFacility<T extends { id: string }>(
  pages: ResolvedAreaPage<T>[],
  facilityId: string,
): ResolvedAreaPage<T> | null {
  return pages.find((p) => p.kind === 'city' && p.soleFacility?.id === facilityId) ?? null;
}

/**
 * Dirección pública de la página de un local, relativa a la portada de su web
 * (sin barra inicial): la que se enlaza y la que va en `url` y `@id` de sus
 * datos estructurados, para que el local sea una sola entidad y ningún enlace
 * pase por una redirección.
 *
 * - Su ciudad tiene página propia que sustituye a la ficha (único local de la
 *   ciudad, o D1): `trasteros-en-<ciudad>` (la ficha redirige ahí).
 * - Un solo local en todo el negocio (sin página de ciudad): `''`, la portada (la ficha lleva
 *   la canónica a la portada).
 * - Si no: su ficha, `<publicSlug>`. Sin `publicSlug`, null (no tiene página).
 */
export function facilityPagePath<
  T extends { id: string; city: string | null; publicSlug: string | null },
>(facility: T, all: readonly T[], options: ResolveAreaPagesOptions = {}): string | null {
  const pages = resolveAreaPages([...all], [], options);
  const city = cityPageReplacingFacility(pages, facility.id);
  if (city) return areaPagePath(city.slug);
  if (all.length === 1) return '';
  return facility.publicSlug;
}

/** Página de la ciudad del local con varios locales (para enlazarla desde la ficha). */
export function cityPageOfFacility<T extends { id: string }>(
  pages: ResolvedAreaPage<T>[],
  facilityId: string,
): ResolvedAreaPage<T> | null {
  return (
    pages.find(
      (p) =>
        p.kind === 'city' &&
        p.indexable &&
        !p.soleFacility &&
        p.facilities.some((f) => f.id === facilityId),
    ) ?? null
  );
}

/** Página de zona en el panel: lo guardado + cómo se ve en la web. */
export interface AreaPageDto {
  id: string;
  slug: string;
  name: string;
  facilityIds: string[];
  nearestNote: string | null;
  intro: string | null;
  nearbyAreas: string[];
  faqs: AreaPageFaq[];
  seoTitle: string | null;
  seoDescription: string | null;
  h1: string | null;
  isPublished: boolean;
  updatedAt: string;
}

/** Estado de cada página en la web (para el panel). */
export interface AreaPageOverviewDto {
  slug: string;
  name: string;
  kind: AreaPageKind;
  facilityNames: string[];
  /** Id de la página guardada, si tiene texto propio. */
  pageId: string | null;
  isPublished: boolean;
  redirect: AreaPageRedirect | null;
  /** Local cuya ficha completa se muestra en esta página (único de la ciudad). */
  soleFacilityName: string | null;
  indexable: boolean;
  introWords: number;
  /** Avisos para el panel: sin texto propio, poco texto, sin locales… */
  warnings: ('no_intro' | 'short_intro' | 'no_facilities' | 'not_published')[];
}

export interface AreaPagesSettingsDto {
  pages: AreaPageDto[];
  overview: AreaPageOverviewDto[];
  /** Con un solo local, la portada hace de página de la ciudad. */
  singleFacility: boolean;
}

/** Enlace del pie de la web a una página de zona. */
export interface AreaPageLinkDto {
  name: string;
  kind: AreaPageKind;
  /** Lo que va tras la base de la web: `trasteros-en-<zona>`. */
  path: string;
}

/** Enlaces a las páginas de zona que se ofrecen a Google (para el pie de la web). */
export function areaPageLinks<T>(pages: ResolvedAreaPage<T>[]): AreaPageLinkDto[] {
  return pages.flatMap((p) =>
    p.indexable ? [{ name: p.name, kind: p.kind, path: areaPagePath(p.slug) }] : [],
  );
}

/** Petición de borrador con IA de una página de zona (no guarda nada). */
export const DraftAreaPageSchema = z.object({
  name: z.string().trim().min(2).max(80),
  /** Locales que se muestran (solo zonas cercanas; en una ciudad, los suyos). */
  facilityIds: z.array(z.string().uuid()).max(20).default([]),
});
export type DraftAreaPageInput = z.infer<typeof DraftAreaPageSchema>;

/** Borrador redactado con IA: el tenant lo revisa antes de guardar. */
export interface AreaPageDraftDto {
  kind: AreaPageKind;
  intro: string;
  nearestNote: string | null;
  nearbyAreas: string[];
  faqs: AreaPageFaq[];
  seoTitle: string | null;
  seoDescription: string | null;
}

const clip = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t) return null;
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
};

/**
 * Lee la respuesta del modelo (un objeto JSON, aunque venga entre texto o en
 * un bloque de código) y la ajusta a los límites de una página de zona.
 * Devuelve null si no hay un texto de introducción utilizable.
 */
export function parseAreaPageDraft(text: string, kind: AreaPageKind): AreaPageDraftDto | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const intro = clip(raw.intro, 4000);
  if (!intro) return null;
  const nearbyAreas = (Array.isArray(raw.nearbyAreas) ? raw.nearbyAreas : [])
    .map((a) => clip(a, 60))
    .filter((a): a is string => !!a && a.length >= 2)
    .slice(0, 15);
  const faqs = (Array.isArray(raw.faqs) ? raw.faqs : [])
    .map((f) => {
      const o = (f ?? {}) as Record<string, unknown>;
      const question = clip(o.question, 200);
      const answer = clip(o.answer, 1500);
      return question && answer && question.length >= 3 && answer.length >= 3
        ? { question, answer }
        : null;
    })
    .filter((f): f is AreaPageFaq => f != null)
    .slice(0, 8);
  return {
    kind,
    intro,
    nearestNote: kind === 'nearby' ? clip(raw.nearestNote, 200) : null,
    nearbyAreas,
    faqs,
    seoTitle: clip(raw.seoTitle, 70),
    seoDescription: clip(raw.seoDescription, 200),
  };
}

/**
 * Zonas que se declaran como área servida en los datos estructurados de la
 * página. Una ciudad con local sí es área servida; una zona cercana sin local
 * no se afirma como tal (D11): solo cuentan las zonas que el negocio declara
 * («también damos servicio a»).
 */
export function areaServedNames(
  page: { kind: AreaPageKind; name: string },
  nearbyAreas: readonly string[],
): string[] {
  return [...(page.kind === 'city' ? [page.name] : []), ...nearbyAreas];
}

/**
 * Texto propio de una página de zona con sus variables de dato real puestas
 * (`{precio_desde}`, `{horario}`, `{ciudad}`, `{local}`; SEO web F6). Una
 * pregunta que queda sin pregunta o sin respuesta se quita.
 */
export function fillAreaContent(
  content: PublicAreaPageContentDto,
  vars: SeoTextVariables,
): PublicAreaPageContentDto {
  const fill = (t: string | null | undefined) => {
    const v = fillSeoVariables(t ?? null, vars);
    return v && v.trim() ? v : null;
  };
  return {
    ...content,
    nearestNote: fill(content.nearestNote),
    intro: fill(content.intro),
    faqs: content.faqs.flatMap((f) => {
      const question = fill(f.question);
      const answer = fill(f.answer);
      return question && answer ? [{ question, answer }] : [];
    }),
    seoTitle: fill(content.seoTitle),
    seoDescription: fill(content.seoDescription),
    h1: fill(content.h1),
  };
}
