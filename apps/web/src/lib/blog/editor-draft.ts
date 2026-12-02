/**
 * Copia en el navegador de lo que se está escribiendo en una entrada del blog,
 * para no perderlo si se cierra la pestaña o se cae la conexión. Se guarda por
 * entrada (`storageos.blog.draft.<id>` o `.new`) y se borra al guardar. El
 * almacenamiento puede no estar disponible (modo privado, sin permiso): todo
 * va en try/catch y sin él el editor funciona igual.
 */

export interface BlogEditorDraft {
  savedAt: number;
  title: string;
  slug: string;
  excerpt: string;
  contentMarkdown: string;
  seoTitle: string;
  seoDescription: string;
  coverImageAlt: string;
  authorName: string;
  categoriesText: string;
  showToc: boolean;
}

const PREFIX = 'storageos.blog.draft.';

export function blogDraftKey(postId: string | null | undefined): string {
  return `${PREFIX}${postId ?? 'new'}`;
}

export function readBlogDraft(key: string): BlogEditorDraft | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<BlogEditorDraft>;
    if (typeof v.savedAt !== 'number' || typeof v.contentMarkdown !== 'string') return null;
    const text = (x: unknown) => (typeof x === 'string' ? x : '');
    return {
      savedAt: v.savedAt,
      title: text(v.title),
      slug: text(v.slug),
      excerpt: text(v.excerpt),
      contentMarkdown: v.contentMarkdown,
      seoTitle: text(v.seoTitle),
      seoDescription: text(v.seoDescription),
      coverImageAlt: text(v.coverImageAlt),
      authorName: text(v.authorName),
      categoriesText: text(v.categoriesText),
      showToc: v.showToc !== false,
    };
  } catch {
    return null;
  }
}

export function writeBlogDraft(key: string, draft: BlogEditorDraft): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Lleno o sin permiso: no se guarda la copia, el editor sigue igual.
  }
}

export function clearBlogDraft(...keys: string[]): void {
  try {
    for (const key of keys) window.localStorage.removeItem(key);
  } catch {
    // Sin permiso: nada que borrar.
  }
}

/** «02/12 17:05» en la hora del navegador. */
export function draftTimeLabel(savedAt: number): string {
  const d = new Date(savedAt);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
