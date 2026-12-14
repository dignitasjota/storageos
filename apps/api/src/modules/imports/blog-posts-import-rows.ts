import {
  BLOG_POST_IMPORT_FIELDS,
  blogSlugify,
  parseBlogCategoriesText,
  type ImportFieldKey,
} from '@storageos/shared';

import type { RowEval, RowEvaluator } from './import-engine';

/**
 * Lo común a los dos importadores de entradas de blog (el de cada negocio y el
 * de trasteros.pro): leer cada fila, validarla con el esquema de su blog y
 * saltar las que repiten dirección. Todo entra en borrador y sin portada.
 */

export type BlogImportField = ImportFieldKey<typeof BLOG_POST_IMPORT_FIELDS>;

/** Otros nombres de columna que se reconocen solos (las etiquetas ya cuentan). */
export const BLOG_IMPORT_ALIASES: Record<string, BlogImportField> = {
  title: 'title',
  titulo: 'title',
  titular: 'title',
  h1: 'title',
  content: 'content',
  contenido: 'content',
  contentmarkdown: 'content',
  markdown: 'content',
  texto: 'content',
  cuerpo: 'content',
  body: 'content',
  articulo: 'content',
  excerpt: 'excerpt',
  resumen: 'excerpt',
  entradilla: 'excerpt',
  extracto: 'excerpt',
  summary: 'excerpt',
  slug: 'slug',
  direccion: 'slug',
  url: 'slug',
  permalink: 'slug',
  categories: 'categories',
  categorias: 'categories',
  categoria: 'categories',
  category: 'categories',
  etiquetas: 'categories',
  tags: 'categories',
  author: 'authorName',
  autor: 'authorName',
  authorname: 'authorName',
  seotitle: 'seoTitle',
  tituloseo: 'seoTitle',
  metatitle: 'seoTitle',
  metatitulo: 'seoTitle',
  titulogoogle: 'seoTitle',
  seodescription: 'seoDescription',
  descripcionseo: 'seoDescription',
  metadescription: 'seoDescription',
  metadescripcion: 'seoDescription',
  descripciongoogle: 'seoDescription',
  coverimagealt: 'coverImageAlt',
  alt: 'coverImageAlt',
  textoalternativo: 'coverImageAlt',
  altportada: 'coverImageAlt',
};

/** Lo que se manda a crear: siempre un borrador. */
export interface BlogImportInput {
  title: string;
  contentMarkdown: string;
  slug?: string;
  excerpt?: string;
  categories: string[];
  authorName?: string;
  seoTitle?: string;
  seoDescription?: string;
  coverImageAlt?: string;
  isPublished: false;
}

/** Nombre en pantalla de cada campo del esquema (para los errores). */
const FIELD_LABELS: Record<string, string> = {
  title: 'Título',
  contentMarkdown: 'Contenido',
  slug: 'Dirección',
  excerpt: 'Resumen',
  categories: 'Categorías',
  authorName: 'Autor',
  seoTitle: 'Título para Google',
  seoDescription: 'Descripción para Google',
  coverImageAlt: 'Texto alternativo de la portada',
};

interface SchemaIssue {
  path: (string | number)[];
  code: string;
  message: string;
  maximum?: unknown;
}

/** Esquema del blog de destino (el de los negocios o el de TrasterOS). */
export interface BlogImportSchema {
  safeParse(
    data: unknown,
  ): { success: true } | { success: false; error: { issues: SchemaIssue[] } };
}

function issueText(issue: SchemaIssue): string {
  const key = String(issue.path[0] ?? '');
  const label = FIELD_LABELS[key] ?? key;
  if (issue.code === 'too_big' && typeof issue.maximum === 'number') {
    return key === 'categories'
      ? `${label}: como mucho ${issue.maximum}`
      : `${label}: como mucho ${issue.maximum.toLocaleString('es-ES')} caracteres`;
  }
  if (issue.code === 'too_small') return `Falta: ${label.toLowerCase()}`;
  return label ? `${label}: ${issue.message}` : issue.message;
}

/**
 * Evalúa cada fila: los errores, si repite dirección (con las entradas que ya
 * hay o con otra fila del mismo fichero) y cómo crearla.
 */
export function blogImportEvaluator(args: {
  fieldByColumn: Map<string, BlogImportField>;
  existingSlugs: Set<string>;
  schema: BlogImportSchema;
  create: (input: BlogImportInput) => Promise<string>;
}): RowEvaluator {
  const seen = new Set<string>();
  return (raw): RowEval => {
    const get = (field: BlogImportField): string => {
      for (const [col, f] of args.fieldByColumn) if (f === field) return (raw[col] ?? '').trim();
      return '';
    };
    const optional = (value: string): string | undefined => value || undefined;
    const title = get('title');
    const slugText = get('slug');
    const input: BlogImportInput = {
      title,
      // El Markdown se conserva tal cual (los saltos de línea importan).
      contentMarkdown: get('content').replace(/\r\n?/g, '\n'),
      categories: parseBlogCategoriesText(get('categories')),
      isPublished: false,
    };
    const optionals: [keyof BlogImportInput, BlogImportField][] = [
      ['slug', 'slug'],
      ['excerpt', 'excerpt'],
      ['authorName', 'authorName'],
      ['seoTitle', 'seoTitle'],
      ['seoDescription', 'seoDescription'],
      ['coverImageAlt', 'coverImageAlt'],
    ];
    for (const [key, field] of optionals) {
      const value = optional(get(field));
      if (value) (input as unknown as Record<string, unknown>)[key] = value;
    }

    const errors: string[] = [];
    const parsed = args.schema.safeParse(input);
    if (!parsed.success) errors.push(...parsed.error.issues.map(issueText));
    const slug = blogSlugify(slugText || title);
    if (!slug && title) errors.push('Dirección: tiene que llevar letras o números');
    if (errors.length) return { status: 'error', errors: [...new Set(errors)] };

    const duplicate = args.existingSlugs.has(slug) || seen.has(slug);
    seen.add(slug);
    if (duplicate) {
      return {
        status: 'duplicate',
        errors: [`Ya hay una entrada con la dirección «${slug}»: se salta`],
        // `runCommit` cuenta una repetida como «omitida» si tiene cómo crearse;
        // los importadores de blog siempre las saltan, así que nunca se llama.
        create: () => Promise.reject(new Error('Entrada repetida: se salta')),
      };
    }
    return { status: 'valid', errors: [], create: () => args.create(input) };
  };
}
