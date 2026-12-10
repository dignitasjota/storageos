import { useEffect, useRef, useState } from 'react';

/**
 * Copia en el navegador de lo que se está escribiendo en una entrada del blog,
 * para no perderlo si se cierra la pestaña o se cae la conexión. Se guarda por
 * entrada (`storageos.blog.draft.<id>` o `.new`; las del blog de trasteros.pro,
 * `storageos.platform-blog.draft.…`) y se borra al guardar. El almacenamiento
 * puede no estar disponible (modo privado, sin permiso): todo va en try/catch y
 * sin él el editor funciona igual.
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
const PLATFORM_PREFIX = 'storageos.platform-blog.draft.';

/** Blog del negocio (por defecto) o de trasteros.pro (panel admin). */
export type BlogDraftScope = 'tenant' | 'platform';

export function blogDraftKey(
  postId: string | null | undefined,
  scope: BlogDraftScope = 'tenant',
): string {
  return `${scope === 'platform' ? PLATFORM_PREFIX : PREFIX}${postId ?? 'new'}`;
}

/** Lo que se copia de una entrada (sin la hora). */
export type BlogDraftFields = Omit<BlogEditorDraft, 'savedAt'>;

const DRAFT_FIELDS: (keyof BlogDraftFields)[] = [
  'title',
  'slug',
  'excerpt',
  'contentMarkdown',
  'seoTitle',
  'seoDescription',
  'coverImageAlt',
  'authorName',
  'categoriesText',
  'showToc',
];

function sameDraft(a: BlogDraftFields, b: BlogDraftFields): boolean {
  return DRAFT_FIELDS.every((k) => a[k] === b[k]);
}

/** Lo escrito mientras hay una copia anterior ofrecida y sin decidir: no la pisa. */
const editsKey = (key: string) => `${key}.edits`;

/**
 * Copia en el navegador de un editor del blog: al abrir, si hay una copia
 * distinta de lo guardado (`saved`), la ofrece (`offer`) y la conserva hasta que
 * se recupera, se descarta o se guarda; mientras se escribe con cambios
 * (`dirty`), guarda lo escrito cada medio segundo como mucho; si se deshacen los
 * cambios, la borra. Lo usan el editor del panel del negocio y el del panel admin.
 */
export function useBlogDraftBackup({
  open,
  draftKey,
  initialKey,
  saved,
  fields,
  dirty,
}: {
  open: boolean;
  /** Clave de la entrada que se edita ahora (cambia al crearla). */
  draftKey: string;
  /** Clave con la que se abrió el editor (la de la entrada o la de «nueva»). */
  initialKey: string;
  /** Lo guardado de la entrada al abrir (o vacío si es nueva). */
  saved: BlogDraftFields;
  fields: BlogDraftFields;
  dirty: boolean;
}): {
  offer: BlogEditorDraft | null;
  /** Ya se ha aplicado la copia (o se descarta): deja de ofrecerla. */
  dismiss: () => void;
  discard: () => void;
} {
  const [offer, setOffer] = useState<BlogEditorDraft | null>(null);
  // Sin haber cambiado nada no se borra: la copia que hubiera es de otra vez.
  const wasDirty = useRef(false);

  // Al abrir: si hay una copia en el navegador distinta de lo guardado, se ofrece.
  useEffect(() => {
    if (!open) return;
    const [d] = [readBlogDraft(initialKey), readBlogDraft(editsKey(initialKey))]
      .filter((x): x is BlogEditorDraft => !!x)
      .sort((a, b) => b.savedAt - a.savedAt);
    if (!d) return;
    if (sameDraft(d, saved)) clearBlogDraft(initialKey);
    else setOffer(d);
    // Solo al abrir el editor (se monta de nuevo para cada entrada).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const serialized = JSON.stringify(fields);
  // Mientras se escribe, la copia se guarda en el navegador (cada medio segundo como mucho).
  useEffect(() => {
    if (!open) return;
    if (!dirty) {
      if (wasDirty.current && !offer) clearBlogDraft(draftKey);
      wasDirty.current = false;
      return;
    }
    wasDirty.current = true;
    const timer = window.setTimeout(
      () =>
        writeBlogDraft(offer ? editsKey(draftKey) : draftKey, {
          savedAt: Date.now(),
          ...(JSON.parse(serialized) as BlogDraftFields),
        }),
      500,
    );
    return () => window.clearTimeout(timer);
  }, [open, offer, dirty, draftKey, serialized]);

  return {
    offer,
    dismiss: () => setOffer(null),
    discard: () => {
      clearBlogDraft(draftKey);
      setOffer(null);
    },
  };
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
    for (const key of keys) {
      window.localStorage.removeItem(key);
      window.localStorage.removeItem(editsKey(key));
    }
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
