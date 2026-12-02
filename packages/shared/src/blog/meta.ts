/**
 * Metadatos visibles de una entrada del blog del negocio (SEO F3): autor,
 * categorías y fecha, más las reglas de contenido que afectan a la página
 * (un solo H1 por página, B12). Funciones puras: las usan el API (guardar),
 * el panel (validar mientras se escribe) y la web pública (pintar y JSON-LD).
 */

/** Máximo de categorías por entrada. */
export const BLOG_MAX_CATEGORIES = 3;
/** Longitud máxima de una categoría (texto corto). */
export const BLOG_CATEGORY_MAX_LENGTH = 40;
/** Longitud máxima del nombre del autor. */
export const BLOG_AUTHOR_MAX_LENGTH = 80;

/**
 * Categorías limpias: sin espacios sobrantes, sin vacías y sin repetidas (no
 * distingue mayúsculas: «Precios» y «precios» son la misma). Conserva el
 * orden de la primera aparición.
 */
export function normalizeBlogCategories(input: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const value = raw.replace(/\s+/g, ' ').trim();
    if (!value) continue;
    const key = value.toLocaleLowerCase('es-ES');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * Dirección de una categoría en el filtro del blog (`?categoria=<slug>`): sin
 * acentos, en minúsculas y con guiones. Dos categorías que solo cambian en
 * mayúsculas o acentos dan el mismo slug. `+`, `#` y `&` se escriben con
 * letras para que «C++», «C#» o «I+D» no se queden en «c» o «i-d». Una
 * categoría hecha solo de signos da un slug vacío: no tiene filtro.
 */
export function blogCategorySlug(category: string): string {
  return category
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\+/g, '-mas-')
    .replace(/#/g, '-sharp-')
    .replace(/&/g, '-y-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** Texto del campo del panel («Precios, Consejos») → lista limpia. */
export function parseBlogCategoriesText(text: string): string[] {
  return normalizeBlogCategories(text.split(','));
}

/**
 * Autor de una entrada para los datos estructurados. Sin autor no hay campo
 * `author` (Google no lo exige y no inventamos uno).
 */
export function blogPostingAuthor(
  authorName: string | null | undefined,
): { '@type': 'Person'; name: string } | undefined {
  const name = authorName?.trim();
  return name ? { '@type': 'Person', name } : undefined;
}

/**
 * B12: un `#` (título de nivel 1) dentro del contenido se pinta como H2, para
 * que la página tenga un solo H1 (el de la entrada). Solo cambia el marcado,
 * no el texto. Ignora lo que está dentro de un bloque de código y convierte
 * también los títulos subrayados con `===` (setext).
 */
export function demoteBlogH1(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '```';
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    // Título subrayado con `===`: su línea anterior (si es texto) pasa a `##`.
    if (/^ {0,3}=+\s*$/.test(line) && out.length > 0) {
      const prev = out[out.length - 1] ?? '';
      if (prev.trim() && !/^\s*(#|[-*+]\s|\d+\.\s|>|\|)/.test(prev)) {
        out[out.length - 1] = `## ${prev.trim()}`;
        continue;
      }
    }
    // Hasta tres espacios delante siguen siendo un título en Markdown.
    out.push(line.replace(/^( {0,3})#(?=\s|$)/, '$1##'));
  }
  return out.join('\n');
}
