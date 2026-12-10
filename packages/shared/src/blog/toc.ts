/**
 * Índice («En este artículo») y tiempo de lectura de una entrada del blog.
 *
 * El índice sale de los subtítulos `##` y `###` del texto (tras convertir los
 * `#` en `##`, B12) y cada subtítulo recibe un `id` estable: el texto en
 * minúsculas, sin acentos y con guiones, con `-2`, `-3`… si se repite. La
 * misma función da los `id` a la página y al índice, así los enlaces casan.
 */

import { readingMinutes } from '../admin/platform-blog';

import { splitBlogContent, type BlogContentOptions } from './content';
import { demoteBlogH1 } from './meta';

/** Subtítulos de nivel 2 a partir de los que se enseña el índice. */
export const BLOG_TOC_MIN_H2 = 3;

export interface BlogHeading {
  level: 2 | 3;
  /** Texto visible (sin la sintaxis de negritas, enlaces…). */
  text: string;
  /** Texto pasado a dirección, antes de quitar repeticiones. */
  base: string;
  /** `id` del subtítulo en la página. */
  id: string;
}

/**
 * Texto de un subtítulo o de una línea sin la sintaxis de Markdown en línea.
 * Los cuantificadores van acotados: sin tope, una línea con miles de «[» o «<»
 * sin cerrar tardaba segundos (cada una se recorría hasta el final).
 */
export function blogPlainText(raw: string): string {
  return raw
    .replace(/!\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, '$1')
    .replace(/\[([^\]]{0,300})\]\([^)]{0,2000}\)/g, '$1')
    .replace(/`+/g, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|[^\w])[*_]([^*_]+)[*_](?=[^\w]|$)/g, '$1$2')
    .replace(/<[^>]{0,500}>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Texto → `id`: sin acentos, minúsculas y guiones (vacío → «seccion»). */
export function blogHeadingSlug(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60)
      .replace(/-+$/, '') || 'seccion'
  );
}

/** Reparte `id` sin repetir: el segundo «Precios» es `precios-2`. */
export function createBlogHeadingIds(): (base: string) => string {
  const used = new Set<string>();
  return (base) => {
    let id = base;
    // `precios-2` también puede ser el texto de otro subtítulo: se salta.
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
}

const ATX_OPEN_RE = /^ {0,3}(#{2,3})[ \t]/;

/**
 * `## Texto ##` → nivel y texto. Se recorta a mano: una sola expresión con el
 * cierre opcional tenía retroceso cúbico en líneas con muchos espacios.
 */
function parseAtxHeading(line: string): { level: 2 | 3; raw: string } | null {
  const open = ATX_OPEN_RE.exec(line);
  if (!open) return null;
  const rest = line.slice(open[0].length).trim();
  let end = rest.length;
  while (end > 0 && rest[end - 1] === '#') end -= 1;
  const raw = rest.slice(0, end).trimEnd() || rest.slice(0, 1);
  return raw ? { level: open[1]!.length === 2 ? 2 : 3, raw } : null;
}
const SETEXT_H2_RE = /^ {0,3}-+[ \t]*$/;

/**
 * Subtítulos `##` y `###` de un trozo de Markdown (fuera de bloques de
 * código), con su `id`. `assign` reparte los `id` (comparte la cuenta entre
 * trozos del mismo texto).
 */
export function blogHeadings(
  markdown: string,
  assign: (base: string) => string = createBlogHeadingIds(),
): BlogHeading[] {
  const out: BlogHeading[] = [];
  let fence: string | null = null;
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1]!;
      else if (fence === fenceMatch[1]) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const atx = parseAtxHeading(line);
    let level: 2 | 3 | null = null;
    let raw = '';
    if (atx) {
      level = atx.level;
      raw = atx.raw;
    } else if (SETEXT_H2_RE.test(line) && i > 0) {
      // Texto subrayado con `---` justo debajo: también es un subtítulo de nivel 2.
      const prev = lines[i - 1]!;
      if (prev.trim() && !/^\s*(#|[-*+]\s|\d+\.\s|>|\||```|~~~)/.test(prev)) {
        level = 2;
        raw = prev;
      }
    }
    if (!level) continue;
    const text = blogPlainText(raw);
    if (!text) continue;
    const base = blogHeadingSlug(text);
    out.push({ level, text: text.slice(0, 160), base, id: assign(base) });
  }
  return out;
}

/** Subtítulos de cada trozo de texto de una entrada, con `id` únicos en toda ella. */
export function blogHeadingsByBlock(
  markdown: string,
  opts: BlogContentOptions = {},
): BlogHeading[][] {
  const assign = createBlogHeadingIds();
  return splitBlogContent(markdown, opts).map((b) =>
    b.type === 'markdown' ? blogHeadings(demoteBlogH1(b.text), assign) : [],
  );
}

/** Índice de la entrada, o `[]` si tiene menos de `BLOG_TOC_MIN_H2` subtítulos de nivel 2. */
export function blogTableOfContents(
  markdown: string,
  opts: BlogContentOptions = {},
): BlogHeading[] {
  const all = blogHeadingsByBlock(markdown, opts).flat();
  return all.filter((h) => h.level === 2).length >= BLOG_TOC_MIN_H2 ? all : [];
}

/**
 * Lo que se lee de una entrada: el texto sin la sintaxis de Markdown ni la de
 * los bloques (los widgets y los vídeos no cuentan).
 */
export function blogReadableText(markdown: string, opts: BlogContentOptions = {}): string {
  return splitBlogContent(markdown, opts)
    .map((b) => {
      switch (b.type) {
        case 'markdown':
          return (
            b.text
              .split('\n')
              // Sin `^\s*` antes del `\|?\s*`: los dos juntos retrocedían en líneas de espacios.
              .filter((l) => !/^(```|~~~|\|?\s*:?-{3,})/.test(l.trimStart()))
              .map((l) => blogPlainText(l.replace(/^\s*(#{1,6}|>|[-*+]|\d+\.)\s+/, '')))
              .join(' ')
          );
        case 'button':
          return b.label;
        case 'comparison':
          return b.columns.map((c) => `${c.title} ${c.subtitle ?? ''}`).join(' ');
        case 'faq':
          return b.items.map((it) => `${it.question} ${blogPlainText(it.answer)}`).join(' ');
        case 'callout':
          return blogPlainText(b.text);
        default:
          return '';
      }
    })
    .join(' ')
    .replace(/[|]/g, ' ');
}

/** Minutos de lectura de una entrada (unas 200 palabras por minuto, mínimo uno). */
export function blogReadingMinutes(markdown: string, opts: BlogContentOptions = {}): number {
  return readingMinutes(blogReadableText(markdown, opts));
}
