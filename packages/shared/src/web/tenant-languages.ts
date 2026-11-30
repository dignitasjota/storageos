/**
 * Inglés de la web de un negocio (SEO web D6, B9).
 *
 * Solo se ofrece como versión inglesa (con `hreflang="en"`) una página cuyo
 * contenido principal existe en inglés: la plantilla de la portada, `/precios`,
 * `/contacto`, la ficha de un local y una página de ciudad sin texto propio
 * (todo con textos generados). Lo que escribe el negocio en español (entradas
 * del blog, el listado del blog con sus títulos y resúmenes, y las páginas de
 * zona o de ciudad con texto propio) no tiene versión inglesa: la dirección
 * `/l/en/...` sigue funcionando para quien navega en inglés, pero su canónica
 * es la española y ninguna de las dos se anuncia con `hreflang`.
 */

import type { PublicAreaPageContentDto } from './area-pages';

/** Tipos de página de la web de un negocio a efectos de idioma. */
export type TenantPageKind = 'home' | 'section' | 'facility' | 'area' | 'blog_list' | 'blog_post';

/** Contenido propio de una página de zona (lo que cuenta para el idioma). */
type AreaOwnText = Pick<PublicAreaPageContentDto, 'intro' | 'nearestNote' | 'faqs'>;

/**
 * ¿La página de zona lleva texto escrito por el negocio? (introducción, nota
 * del centro más cercano o preguntas propias). El título y la descripción SEO
 * propios no cuentan: en inglés se usan los generados.
 */
export function areaPageHasOwnText(content: AreaOwnText | null | undefined): boolean {
  if (!content) return false;
  return (
    !!content.intro?.trim() ||
    !!content.nearestNote?.trim() ||
    content.faqs.some((f) => !!f.question.trim() || !!f.answer.trim())
  );
}

/**
 * ¿Tiene la página una versión inglesa de verdad? Las zonas dependen de si
 * llevan texto propio; el blog nunca (lo escribe el negocio en español).
 */
export function tenantPageTranslated(
  kind: TenantPageKind,
  areaContent?: AreaOwnText | null,
): boolean {
  switch (kind) {
    case 'home':
    case 'section':
    case 'facility':
      return true;
    case 'area':
      return !areaPageHasOwnText(areaContent);
    case 'blog_list':
    case 'blog_post':
      return false;
  }
}

/**
 * Canónica y alternativas de idioma de una página con versión española (`es`)
 * e inglesa (`en`). Sin traducción, la canónica de las dos es la española y no
 * hay `hreflang` (ni `en` ni la propia española, que quedaría sola).
 */
export function tenantLanguageLinks(
  urls: { es: string; en: string },
  locale: 'es' | 'en',
  translated: boolean,
): { canonical: string; languages?: Record<string, string> } {
  if (!translated) return { canonical: urls.es };
  return {
    canonical: locale === 'en' ? urls.en : urls.es,
    languages: { es: urls.es, en: urls.en, 'x-default': urls.es },
  };
}

/** Longitud máxima del título inglés de la portada (Google corta hacia los 60). */
export const ENGLISH_HOME_TITLE_MAX = 60;

/** Recorta por palabras sin pasar de `max` (con «…» si hace falta). */
function clampWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s·,–-]+$/, '')}…`;
}

/**
 * Título en inglés de la portada (`/l/en`), generado con datos reales: el
 * título SEO y el titular de la portada los escribe el negocio en español.
 * Prueba de más completo a más corto y se queda con el primero que cabe.
 */
export function englishHomeTitle(input: {
  tenantName: string;
  /** Localidades de sus locales, sin repetir. */
  cities: string[];
  /** Precio «desde» ya formateado (p. ej. «€25»), o null. */
  fromPrice: string | null;
}): string {
  const name = input.tenantName.trim();
  const cities = input.cities.map((c) => c.trim()).filter(Boolean);
  const where = cities.join(', ');
  const first = cities[0] ?? '';
  const price = input.fromPrice ? ` from ${input.fromPrice}/month` : '';
  const candidates = [
    ...(where ? [`Storage units in ${where}${price} · ${name}`] : []),
    ...(where ? [`Storage units in ${where} · ${name}`] : []),
    ...(first && first !== where ? [`Storage units in ${first} · ${name}`] : []),
    ...(!where && price ? [`Storage units${price} · ${name}`] : []),
    `Storage units · ${name}`,
  ];
  const fit = candidates.find((c) => c.length <= ENGLISH_HOME_TITLE_MAX);
  return fit ?? clampWords(`Storage units · ${name}`, ENGLISH_HOME_TITLE_MAX);
}
