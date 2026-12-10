/**
 * Comprobación de una entrada del blog de trasteros.pro antes de publicarla.
 *
 * `block` es solo lo que dejaría la página rota a la vista (sintaxis suelta,
 * imágenes que no cargan, huecos sin rellenar): con eso no se publica. Lo demás
 * son avisos.
 *
 * Las expresiones regulares llevan los cuantificadores acotados: se pasan sobre
 * todo el texto de la entrada también en el servidor.
 */

import { splitBlogContent } from './content';
import { blogHeadingsByBlock, blogReadableText } from './toc';

export type BlogPublishIssueLevel = 'block' | 'warn';

export interface BlogPublishIssue {
  level: BlogPublishIssueLevel;
  code:
    | 'no_title'
    | 'no_content'
    | 'image_uploading'
    | 'image_broken'
    | 'placeholder'
    | 'broken_block'
    | 'no_cover'
    | 'no_cover_alt'
    | 'no_excerpt'
    | 'seo_title_length'
    | 'seo_description_length'
    | 'image_without_alt'
    | 'no_subtitles'
    | 'maybe_placeholder'
    | 'broken_link'
    | 'unpublished_link';
  message: string;
}

export interface BlogPublishCheckInput {
  title: string;
  excerpt?: string | null;
  contentMarkdown: string;
  seoTitle?: string | null;
  seoDescription?: string | null;
  hasCover?: boolean;
  coverImageAlt?: string | null;
}

/** Direcciones de la web que se conocen, para avisar de enlaces internos rotos. */
export interface BlogLinkTargets {
  /** Rutas que responden (`/precios`, `/blog/mi-entrada`…). */
  published: ReadonlySet<string>;
  /** Rutas de entradas y casos que existen pero aún no se ven. */
  unpublished: ReadonlySet<string>;
}

/** Páginas fijas de trasteros.pro (las de funcionalidades y soluciones las pone la web). */
export const PLATFORM_STATIC_PATHS = [
  '/',
  '/blog',
  '/precios',
  '/register',
  '/login',
  '/funcionalidades',
  '/soluciones',
  '/casos-de-exito',
  '/calculadora-rentabilidad-trasteros',
  '/privacidad',
  '/terminos',
  '/cookies',
  '/eliminar-datos',
  '/declaracion-responsable',
  '/rastreador',
  '/forgot-password',
  '/forgot-tenant',
] as const;

/** Rutas con parte variable que no se pueden comprobar: se dan por buenas. */
const UNCHECKED_PREFIXES = ['/portal', '/g/', '/legal/', '/s/', '/book/'];

const IMAGE_RE = /!\[([^\]\n]{0,300})\]\(([^)\n]{0,2000})\)/g;
const LINK_RE = /\]\(\s{0,5}([^)\s]{1,2000})/g;
const HOLE_RE =
  /\[ {0,5}(?:[Cc]ifra|CIFRA|TODO|PENDIENTE|RELLENAR|COMPLETAR|XXX)\b[^\]\n]{0,100}\](?!\()/;
const ELLIPSIS_HOLE_RE = /\[(?:…|\.\.\.)\](?!\()/;
const UPLOADING_RE = /!\[Subiendo imagen…[^\]\n]{0,20}\]\(\)/;

const SEO_TITLE_MIN = 25;
const SEO_TITLE_MAX = 65;
const SEO_DESCRIPTION_MIN = 70;
const SEO_DESCRIPTION_MAX = 160;
/** A partir de estas palabras, un texto sin subtítulos cuesta de leer. */
const SUBTITLES_FROM_WORDS = 300;

/** El texto fuera de los bloques de código (dentro, la sintaxis es un ejemplo). */
function outsideCode(markdown: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1] ?? null;
    if (mark) {
      if (fence === null) fence = mark;
      else if (fence === mark) fence = null;
      continue;
    }
    if (fence === null) out.push(line.replace(/`[^`\n]{0,500}`/g, ''));
  }
  return out.join('\n');
}

/** `/ruta` de un enlace propio (relativo o a trasteros.pro), o null si va fuera. */
export function platformLinkPath(href: string): string | null {
  const own = /^https?:\/\/(?:www\.)?trasteros\.pro(?=[/?#]|$)/i.exec(href);
  const rest = own ? href.slice(own[0].length) || '/' : href;
  if (!rest.startsWith('/') || rest.startsWith('//')) return null;
  const path = rest.split(/[?#]/)[0] || '/';
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function hrefsOf(markdown: string): string[] {
  const out: string[] = [];
  for (const block of splitBlogContent(markdown, { site: 'platform' })) {
    if (block.type === 'button' || block.type === 'cta_card') out.push(block.href);
    const texts =
      block.type === 'markdown' || block.type === 'callout'
        ? [block.text]
        : block.type === 'faq'
          ? block.items.map((i) => i.answer)
          : [];
    for (const text of texts) {
      const clean = outsideCode(text).replace(IMAGE_RE, '');
      for (const m of clean.matchAll(LINK_RE)) out.push(m[1]!);
    }
  }
  return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function platformBlogPublishCheck(
  input: BlogPublishCheckInput,
  targets?: BlogLinkTargets,
): BlogPublishIssue[] {
  const issues: BlogPublishIssue[] = [];
  const block = (code: BlogPublishIssue['code'], message: string) =>
    issues.push({ level: 'block', code, message });
  const warn = (code: BlogPublishIssue['code'], message: string) =>
    issues.push({ level: 'warn', code, message });

  const title = input.title.trim();
  const content = input.contentMarkdown;
  if (!title) block('no_title', 'Falta el título.');
  if (!content.trim()) block('no_content', 'La entrada no tiene texto.');

  const visible = outsideCode(content);
  const uploading = UPLOADING_RE.test(visible);
  if (uploading) {
    block(
      'image_uploading',
      'Hay una imagen que no terminó de subirse: quítala y súbela otra vez.',
    );
  }
  let broken = 0;
  let withoutAlt = 0;
  for (const m of visible.matchAll(IMAGE_RE)) {
    const alt = m[1]!.trim();
    const url = m[2]!.trim().split(/\s/)[0] ?? '';
    if (!/^(https?:\/\/\S|\/(?!\/))/i.test(url)) {
      if (!alt.startsWith('Subiendo imagen…')) broken += 1;
    } else if (!alt) withoutAlt += 1;
  }
  if (broken > 0) {
    block(
      'image_broken',
      `${plural(broken, 'imagen no tiene', 'imágenes no tienen')} una dirección válida y saldría rota.`,
    );
  }

  const hole = HOLE_RE.exec(`${title}\n${input.excerpt ?? ''}\n${visible}`);
  if (hole) block('placeholder', `Queda un hueco sin rellenar: ${hole[0].slice(0, 60)}`);
  else if (ELLIPSIS_HOLE_RE.test(visible)) {
    warn('maybe_placeholder', 'Hay un «[…]» en el texto: comprueba que no sea un hueco.');
  }

  // Líneas `[[…]]` que no se reconocen como bloque: el lector vería la sintaxis.
  for (const b of splitBlogContent(content, { site: 'platform' })) {
    if (b.type !== 'markdown') continue;
    const loose = outsideCode(b.text)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('[[') && l.endsWith(']]'));
    if (loose) {
      block(
        'broken_block',
        `Un bloque está mal escrito y se vería como texto: ${loose.slice(0, 80)}`,
      );
      break;
    }
  }

  if (!input.hasCover)
    warn('no_cover', 'Sin portada: en el listado y al compartirla sale sin imagen.');
  else if (!input.coverImageAlt?.trim()) {
    warn('no_cover_alt', 'La portada no tiene texto alternativo (se usará el título).');
  }
  if (!input.excerpt?.trim())
    warn('no_excerpt', 'Sin entradilla: en el listado solo sale el título.');

  const seoTitle = input.seoTitle?.trim() || `${title} | TrasterOS`;
  if (title && seoTitle.length > SEO_TITLE_MAX) {
    warn(
      'seo_title_length',
      `El título para Google tiene ${seoTitle.length} caracteres: se cortará (unos ${SEO_TITLE_MAX} como mucho).`,
    );
  } else if (title && seoTitle.length < SEO_TITLE_MIN) {
    warn('seo_title_length', `El título para Google es muy corto (${seoTitle.length} caracteres).`);
  }
  const description = input.seoDescription?.trim() || input.excerpt?.trim() || '';
  if (!description) warn('seo_description_length', 'Sin descripción para Google.');
  else if (description.length > SEO_DESCRIPTION_MAX) {
    warn(
      'seo_description_length',
      `La descripción para Google tiene ${description.length} caracteres: se cortará (unos ${SEO_DESCRIPTION_MAX}).`,
    );
  } else if (description.length < SEO_DESCRIPTION_MIN) {
    warn(
      'seo_description_length',
      `La descripción para Google es muy corta (${description.length} caracteres).`,
    );
  }

  if (withoutAlt > 0) {
    warn('image_without_alt', `${plural(withoutAlt, 'imagen', 'imágenes')} sin texto alternativo.`);
  }

  const words = blogReadableText(content, { site: 'platform' }).split(/\s+/).filter(Boolean).length;
  const h2 = blogHeadingsByBlock(content, { site: 'platform' })
    .flat()
    .filter((h) => h.level === 2).length;
  if (words >= SUBTITLES_FROM_WORDS && h2 === 0) {
    warn('no_subtitles', 'Es un texto largo sin ningún subtítulo (##).');
  }

  if (targets) {
    const missing = new Set<string>();
    const hidden = new Set<string>();
    for (const href of hrefsOf(content)) {
      const path = platformLinkPath(href);
      if (!path || targets.published.has(path)) continue;
      if (UNCHECKED_PREFIXES.some((p) => path.startsWith(p))) continue;
      if (targets.unpublished.has(path)) hidden.add(path);
      else missing.add(path);
    }
    if (missing.size > 0) {
      warn('broken_link', `Enlaces que no llevan a ninguna página: ${[...missing].join(', ')}`);
    }
    if (hidden.size > 0) {
      warn('unpublished_link', `Enlaces a algo sin publicar todavía: ${[...hidden].join(', ')}`);
    }
  }

  return issues;
}

/** Lo que impide publicar (vacío = se puede). */
export function blogPublishBlockers(input: BlogPublishCheckInput): BlogPublishIssue[] {
  return platformBlogPublishCheck(input).filter((i) => i.level === 'block');
}
