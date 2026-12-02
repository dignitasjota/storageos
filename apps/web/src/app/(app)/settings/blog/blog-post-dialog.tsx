'use client';

import {
  BLOG_AUTHOR_MAX_LENGTH,
  BLOG_MAX_CATEGORIES,
  BLOG_TOC_MIN_H2,
  BLOG_WIDGETS,
  BLOG_WIDGET_LABELS,
  blogHeadingsByBlock,
  blogImageFileName,
  blogReadingMinutes,
  buttonBlock,
  calloutBlock,
  comparisonBlock,
  faqBlock,
  parseBlogCategoriesText,
  videoBlock,
  widgetBlock,
  type BlogPostDraftDto,
  type BlogPostDto,
  type BlogWidget,
} from '@storageos/shared';
import {
  Columns3,
  HelpCircle,
  Image as ImageIcon,
  ImagePlus,
  Link2,
  Loader2,
  Megaphone,
  MessageSquareWarning,
  MousePointerClick,
  Puzzle,
  Table2,
  Trash2,
  Video,
} from 'lucide-react';
import { NextIntlClientProvider } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { BlogAiDraft } from './blog-ai-draft';
import { BLOG_CTA_MENU, InsertCtaDialog, type BlogCtaKind } from './blog-cta-dialogs';
import { BlogFormatToolbar } from './blog-format-toolbar';
import {
  InsertCalloutDialog,
  InsertComparisonDialog,
  InsertFaqDialog,
  InsertImageDialog,
  InsertTargetDialog,
  InsertVideoDialog,
} from './blog-insert-dialogs';
import { BlogPublishFields, type BlogPublishMode } from './blog-publish-fields';

import { BlogContent } from '@/app/(public)/s/[slug]/blog/blog-content';
import esPublicWeb from '@/app/(public)/s/[slug]/i18n/es.json';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '@/lib/auth/api';
import { useMe } from '@/lib/auth/hooks';
import {
  blogDraftKey,
  clearBlogDraft,
  draftTimeLabel,
  readBlogDraft,
  writeBlogDraft,
  type BlogEditorDraft,
} from '@/lib/blog/editor-draft';
import { inlineEdit, lineEdit, type EditorEdit } from '@/lib/blog/editor-format';
import {
  useBlogPosts,
  useBlogSettings,
  useCreateBlogPost,
  useSetBlogPostCover,
  useUpdateBlogPost,
  useUploadBlogCover,
  useUploadBlogImage,
} from '@/lib/blog/hooks';
import { compressImage } from '@/lib/images/compress';
import { isoToZonedDateTime, zonedDateTimeToIso } from '@/lib/promo-landings/dates';
import { useUnsavedChangesGuard } from '@/lib/unsaved-changes';

/** Tabla de ejemplo que inserta el botón «Tabla»: cabecera, separador y dos filas. */
const TABLE_TEMPLATE = [
  '| Tamaño | Qué cabe | Precio |',
  '| --- | --- | --- |',
  '| 2 m² | Cajas y una bicicleta | 40 € |',
  '| 6 m² | Un piso de 1 habitación | 80 € |',
].join('\n');

const MAX_RELATED = 3;
/** Imágenes que se pueden arrastrar o pegar en el texto (las mismas que la portada). */
const INLINE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** Textos de la web pública que usa la vista previa (índice, recuadros, vídeo). */
const PREVIEW_MESSAGES = {
  publicWeb: { blog: esPublicWeb.publicWeb.blog, common: esPublicWeb.publicWeb.common },
};

function escapeRegExp(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Imágenes del texto sin descripción: `![](https://…)`. */
function imagesWithoutAlt(markdown: string): string[] {
  const urls: string[] = [];
  for (const m of markdown.matchAll(/!\[\s*\]\((https:\/\/[^\s)]+)(?:\s+"[^"]*")?\)/g)) {
    if (!urls.includes(m[1]!)) urls.push(m[1]!);
  }
  return urls;
}
/** Lo que admite el servidor para una portada (también tras comprimirla). */
const MAX_COVER_BYTES = 5 * 1024 * 1024;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Si se pasa, el diálogo edita; si no, crea. Montar con `key` para empezar de cero. */
  post?: BlogPostDto;
}

export function BlogPostDialog({ open, onOpenChange, post }: Props) {
  const ask = useConfirm();
  const me = useMe();
  const allPosts = useBlogPosts();
  const create = useCreateBlogPost();
  const update = useUpdateBlogPost();
  const setCover = useSetBlogPostCover();
  const uploadCover = useUploadBlogCover();
  const uploadImage = useUploadBlogImage();
  const blogSettings = useBlogSettings();
  const fileRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const uploadSeq = useRef(0);

  const [title, setTitle] = useState(post?.title ?? '');
  const [slug, setSlug] = useState(post?.slug ?? '');
  const [excerpt, setExcerpt] = useState(post?.excerpt ?? '');
  const [contentMarkdown, setContentMarkdown] = useState(post?.contentMarkdown ?? '');
  const [seoTitle, setSeoTitle] = useState(post?.seoTitle ?? '');
  const [seoDescription, setSeoDescription] = useState(post?.seoDescription ?? '');
  const [coverImageAlt, setCoverImageAlt] = useState(post?.coverImageAlt ?? '');
  const [coverFileName, setCoverFileName] = useState('');
  const [relatedPostIds, setRelatedPostIds] = useState<string[]>(post?.relatedPostIds ?? []);
  const [authorName, setAuthorName] = useState(post?.authorName ?? '');
  const [categoriesText, setCategoriesText] = useState((post?.categories ?? []).join(', '));
  const [showToc, setShowToc] = useState(post?.showToc ?? true);
  // Validación mientras se escribe: las categorías se separan por comas (máximo 3).
  const categoryList = parseBlogCategoriesText(categoriesText);
  const categoriesTooMany = categoryList.length > BLOG_MAX_CATEGORIES;
  const timeZone = me.data?.tenant.timezone ?? 'Europe/Madrid';
  const initialSchedule = isoToZonedDateTime(post?.publishAt ?? null, timeZone);
  const [mode, setMode] = useState<BlogPublishMode>(
    post?.isPublished ? 'now' : post?.publishAt ? 'schedule' : 'draft',
  );
  const [scheduleDate, setScheduleDate] = useState(initialSchedule.date);
  const [scheduleTime, setScheduleTime] = useState(initialSchedule.time || '09:00');
  // Tras crear, la entrada recién creada: el diálogo sigue abierto para la portada.
  const [saved, setSaved] = useState<BlogPostDto | null>(null);
  const [insert, setInsert] = useState<{ kind: 'link' | 'button'; text: string } | null>(null);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [imageOpen, setImageOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState(false);
  const [callout, setCallout] = useState<{ text: string } | null>(null);
  const [ctaKind, setCtaKind] = useState<BlogCtaKind | null>(null);
  // Imágenes arrastradas o pegadas: cuántas se están subiendo y cuáles faltan por describir.
  const [uploading, setUploading] = useState(0);
  const [altQueue, setAltQueue] = useState<string[]>([]);
  // Copia de lo escrito en el navegador que se ofrece recuperar al abrir.
  const [draftOffer, setDraftOffer] = useState<BlogEditorDraft | null>(null);

  const current = saved ?? post ?? null;
  const readMinutes = blogReadingMinutes(contentMarkdown);
  const h2Count = blogHeadingsByBlock(contentMarkdown)
    .flat()
    .filter((h) => h.level === 2).length;
  const missingAlt = imagesWithoutAlt(contentMarkdown);
  const scheduledIso =
    mode === 'schedule' ? zonedDateTimeToIso(scheduleDate, scheduleTime, timeZone) : null;
  const scheduleOk =
    mode !== 'schedule' || (!!scheduledIso && new Date(scheduledIso).getTime() > Date.now());
  const savedMode: BlogPublishMode = current?.isPublished
    ? 'now'
    : current?.publishAt
      ? 'schedule'
      : 'draft';
  const slugChanged = !!current && !!slug.trim() && slug.trim() !== current.slug;
  const pending = create.isPending || update.isPending;
  const others = (allPosts.data ?? []).filter((p) => p.id !== current?.id);

  // ¿Hay algo escrito sin guardar? (para no perderlo al cerrar sin querer)
  const dirty =
    title !== (current?.title ?? '') ||
    slug !== (current?.slug ?? '') ||
    excerpt !== (current?.excerpt ?? '') ||
    contentMarkdown !== (current?.contentMarkdown ?? '') ||
    seoTitle !== (current?.seoTitle ?? '') ||
    seoDescription !== (current?.seoDescription ?? '') ||
    coverImageAlt !== (current?.coverImageAlt ?? '') ||
    authorName !== (current?.authorName ?? '') ||
    categoryList.join('|') !== (current?.categories ?? []).join('|') ||
    showToc !== (current?.showToc ?? true) ||
    mode !== savedMode ||
    (mode === 'schedule' && scheduledIso !== (current?.publishAt ?? null)) ||
    relatedPostIds.join() !== (current?.relatedPostIds ?? []).join();

  const draftKey = blogDraftKey(current?.id);
  // Salir de la página (o recargarla) con cambios sin guardar también avisa.
  useUnsavedChangesGuard(open && dirty);

  // Al abrir: si hay una copia en el navegador distinta de lo guardado, se ofrece.
  useEffect(() => {
    if (!open) return;
    const key = blogDraftKey(post?.id);
    const d = readBlogDraft(key);
    if (!d) return;
    const same =
      d.title === (post?.title ?? '') &&
      d.slug === (post?.slug ?? '') &&
      d.excerpt === (post?.excerpt ?? '') &&
      d.contentMarkdown === (post?.contentMarkdown ?? '') &&
      d.seoTitle === (post?.seoTitle ?? '') &&
      d.seoDescription === (post?.seoDescription ?? '') &&
      d.coverImageAlt === (post?.coverImageAlt ?? '') &&
      d.authorName === (post?.authorName ?? '') &&
      d.categoriesText === (post?.categories ?? []).join(', ') &&
      d.showToc === (post?.showToc ?? true);
    if (same) clearBlogDraft(key);
    else setDraftOffer(d);
    // Solo al abrir el diálogo (se monta de nuevo para cada entrada).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Mientras se escribe, la copia se guarda en el navegador (cada medio segundo como mucho).
  useEffect(() => {
    if (!open || draftOffer) return;
    if (!dirty) {
      clearBlogDraft(draftKey);
      return;
    }
    const timer = window.setTimeout(
      () =>
        writeBlogDraft(draftKey, {
          savedAt: Date.now(),
          title,
          slug,
          excerpt,
          contentMarkdown,
          seoTitle,
          seoDescription,
          coverImageAlt,
          authorName,
          categoriesText,
          showToc,
        }),
      500,
    );
    return () => window.clearTimeout(timer);
  }, [
    open,
    draftOffer,
    dirty,
    draftKey,
    title,
    slug,
    excerpt,
    contentMarkdown,
    seoTitle,
    seoDescription,
    coverImageAlt,
    authorName,
    categoriesText,
    showToc,
  ]);

  function recoverDraft(d: BlogEditorDraft) {
    setTitle(d.title);
    setSlug(d.slug);
    setExcerpt(d.excerpt);
    setContentMarkdown(d.contentMarkdown);
    setSeoTitle(d.seoTitle);
    setSeoDescription(d.seoDescription);
    setCoverImageAlt(d.coverImageAlt);
    setAuthorName(d.authorName);
    setCategoriesText(d.categoriesText);
    setShowToc(d.showToc);
    setDraftOffer(null);
  }

  function discardDraft() {
    clearBlogDraft(draftKey);
    setDraftOffer(null);
  }

  async function requestOpenChange(next: boolean) {
    if (!next && dirty && !pending) {
      const ok = await ask({
        title: '¿Cerrar sin guardar?',
        description: 'Perderás los cambios que no has guardado.',
        confirmLabel: 'Cerrar sin guardar',
        destructive: true,
      });
      if (!ok) return;
      clearBlogDraft(draftKey);
    }
    onOpenChange(next);
  }

  async function submit() {
    // Solo las relacionadas que siguen existiendo (otra pudo borrarse mientras se editaba).
    const existing = allPosts.data ? new Set(allPosts.data.map((p) => p.id)) : null;
    const input = {
      title,
      slug,
      excerpt,
      contentMarkdown,
      seoTitle,
      seoDescription,
      coverImageAlt,
      authorName,
      categories: categoryList,
      showToc,
      relatedPostIds: existing ? relatedPostIds.filter((id) => existing.has(id)) : relatedPostIds,
      isPublished: mode === 'now',
      // Programada: borrador hasta la fecha; en otro caso, sin programar.
      publishAt: mode === 'schedule' ? scheduledIso : null,
    };
    try {
      if (current) {
        await update.mutateAsync({ id: current.id, input });
        clearBlogDraft(draftKey);
        toast.success('Entrada guardada.');
        onOpenChange(false);
      } else {
        const created = await create.mutateAsync(input);
        clearBlogDraft(blogDraftKey(null), blogDraftKey(created.id));
        setSaved(created);
        setMode(created.isPublished ? 'now' : created.publishAt ? 'schedule' : 'draft');
        toast.success('Entrada creada. Ya puedes subirle una portada.');
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  /** Rellena el formulario con el borrador de la IA (pregunta antes de sustituir lo escrito). */
  async function applyDraft(d: BlogPostDraftDto): Promise<boolean> {
    const hasText = title.trim() || excerpt.trim() || contentMarkdown.trim();
    if (
      hasText &&
      !(await ask({
        title: '¿Sustituir lo escrito?',
        description:
          'El borrador reemplaza el título, el resumen, el texto y los textos para Google que tienes ahora. No se guarda hasta que pulses «Guardar».',
        confirmLabel: 'Sustituir',
      }))
    ) {
      return false;
    }
    setTitle(d.title);
    setExcerpt(d.excerpt ?? '');
    setContentMarkdown(d.contentMarkdown);
    setSeoTitle(d.seoTitle ?? '');
    setSeoDescription(d.seoDescription ?? '');
    return true;
  }

  async function onPickCover(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files?.[0];
    e.target.value = '';
    if (!picked || !current) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(picked.type)) {
      toast.error('Formato no soportado (PNG/JPG/WebP).');
      return;
    }
    // Se reduce en el navegador (una foto de cámara pesa varios MB).
    const file = await compressImage(picked);
    if (file.size > MAX_COVER_BYTES) {
      toast.error('La imagen pesa más de 5 MB incluso reducida. Usa una más pequeña.');
      return;
    }
    // Sin nombre escrito, el del fichero (o el título).
    const name =
      blogImageFileName(coverFileName) ||
      blogImageFileName(picked.name) ||
      blogImageFileName(title);
    setCoverFileName(name);
    try {
      setSaved(await uploadCover.mutateAsync({ id: current.id, file, fileName: name }));
      toast.success('Portada subida.');
    } catch (err) {
      toast.error(
        err instanceof ApiError
          ? err.body.message
          : 'No se pudo subir la portada. Inténtalo de nuevo.',
      );
    }
  }

  async function removeCover() {
    if (!current) return;
    try {
      setSaved(await setCover.mutateAsync({ id: current.id, coverImageKey: null }));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'Error');
    }
  }

  /**
   * Aplica un cambio al texto. Si el editor tiene el foco, con `insertText`
   * del navegador para que «Deshacer» (⌘Z) siga funcionando; si no (p. ej. con
   * otro diálogo abierto encima), cambiando el valor.
   */
  function applyEdit(edit: EditorEdit) {
    const el = editorRef.current;
    let done = false;
    if (el) {
      el.focus();
      if (document.activeElement === el) {
        el.setSelectionRange(edit.start, edit.end);
        done = edit.text
          ? document.execCommand('insertText', false, edit.text)
          : document.execCommand('delete');
        // Algún navegador no avisa del cambio: se lee del propio editor.
        if (done) setContentMarkdown(el.value);
      }
    }
    if (!done) {
      setContentMarkdown(
        (v) => v.slice(0, edit.start) + edit.text + v.slice(Math.min(edit.end, v.length)),
      );
    }
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(edit.selStart, edit.selEnd);
    });
  }

  /** Inserta en el cursor: un enlace en la línea, un bloque en una línea propia. */
  function insertText(text: string, asBlock: boolean) {
    const el = editorRef.current;
    const value = el?.value ?? contentMarkdown;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const chunk = asBlock
      ? `${before && !before.endsWith('\n') ? '\n' : ''}${text}\n${after.startsWith('\n') ? '' : '\n'}`
      : text;
    const caret = start + chunk.length;
    applyEdit({ start, end, text: chunk, selStart: caret, selEnd: caret });
  }

  function formatInline(format: 'bold' | 'italic') {
    const el = editorRef.current;
    if (!el) return;
    applyEdit(inlineEdit(el.value, el.selectionStart, el.selectionEnd, format));
  }

  function formatLines(format: 'h2' | 'h3' | 'ul' | 'ol' | 'quote') {
    const el = editorRef.current;
    if (!el) return;
    applyEdit(lineEdit(el.value, el.selectionStart, el.selectionEnd, format));
  }

  function onEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'b' || key === 'i') {
      e.preventDefault();
      formatInline(key === 'b' ? 'bold' : 'italic');
    }
  }

  /**
   * Imágenes arrastradas o pegadas sobre el texto: se suben una tras otra; un
   * marcador ocupa su sitio mientras tanto y luego se pide la descripción.
   */
  async function uploadInlineImages(files: File[]) {
    const images = files.filter((f) => INLINE_IMAGE_TYPES.includes(f.type));
    if (images.length < files.length) {
      toast.error('Solo se pueden poner imágenes JPG, PNG o WebP.');
    }
    for (const file of images) {
      uploadSeq.current += 1;
      const marker = `![Subiendo imagen… ${uploadSeq.current}]()`;
      insertText(marker, true);
      setUploading((n) => n + 1);
      try {
        const url = await uploadImage.mutateAsync(file);
        setContentMarkdown((v) => v.replace(marker, `![](${url})`));
        setAltQueue((q) => [...q, url]);
      } catch (err) {
        setContentMarkdown((v) => v.replace(`${marker}\n`, '').replace(marker, ''));
        toast.error(
          err instanceof ApiError
            ? err.body.message
            : `No se pudo subir «${file.name}» (JPG, PNG o WebP de hasta 5 MB).`,
        );
      } finally {
        setUploading((n) => n - 1);
      }
    }
  }

  function filesOf(list: DataTransferItemList | null | undefined): File[] {
    return Array.from(list ?? [])
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((f): f is File => !!f && f.type.startsWith('image/'));
  }

  function onEditorPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = filesOf(e.clipboardData?.items);
    // Sin imágenes (texto normal): se pega como siempre.
    if (files.length === 0) return;
    e.preventDefault();
    void uploadInlineImages(files);
  }

  function onEditorDrop(e: React.DragEvent<HTMLTextAreaElement>) {
    const files = filesOf(e.dataTransfer?.items);
    if (files.length === 0) return;
    e.preventDefault();
    void uploadInlineImages(files);
  }

  /** Pone la descripción a una imagen del texto que no la tenía. */
  function describeImage(url: string, markdown: string) {
    const re = new RegExp(`!\\[\\s*\\]\\(${escapeRegExp(url)}(?:\\s+"[^"]*")?\\)`);
    setContentMarkdown((v) => v.replace(re, markdown));
  }

  function selectedText(): string {
    const el = editorRef.current;
    if (!el) return '';
    return contentMarkdown.slice(el.selectionStart, el.selectionEnd);
  }

  function toggleRelated(id: string) {
    setRelatedPostIds((ids) =>
      ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id].slice(0, MAX_RELATED),
    );
  }

  return (
    <Dialog open={open} onOpenChange={(o) => void requestOpenChange(o)}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{current ? 'Editar entrada' : 'Nueva entrada'}</DialogTitle>
        </DialogHeader>

        {draftOffer && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
          >
            <span>
              Tienes cambios sin guardar del {draftTimeLabel(draftOffer.savedAt)} en este navegador.
            </span>
            <span className="flex gap-2">
              <Button type="button" size="sm" onClick={() => recoverDraft(draftOffer)}>
                Recuperar
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={discardDraft}>
                Descartar
              </Button>
            </span>
          </div>
        )}

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="space-y-3">
            <BlogAiDraft onDraft={applyDraft} />
            <div className="space-y-1">
              <Label>Título</Label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
            </div>
            <div className="space-y-1">
              <Label>Slug (URL)</Label>
              <Input
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="se genera del título si lo dejas vacío"
                maxLength={120}
              />
              {slugChanged && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  La dirección anterior (/blog/{current?.slug}) seguirá funcionando: llevará a la
                  nueva, también desde Google y los enlaces que hayas compartido.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Autor (opcional)</Label>
                <Input
                  value={authorName}
                  onChange={(e) => setAuthorName(e.target.value)}
                  maxLength={BLOG_AUTHOR_MAX_LENGTH}
                  placeholder="Nombre que firma la entrada"
                />
                <p className="text-xs text-muted-foreground">Si lo dejas vacío, no se muestra.</p>
              </div>
              <div className="space-y-1">
                <Label>Categorías (opcional)</Label>
                <Input
                  value={categoriesText}
                  onChange={(e) => setCategoriesText(e.target.value)}
                  placeholder="Precios, Consejos"
                  aria-invalid={categoriesTooMany}
                />
                <p
                  className={
                    categoriesTooMany ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'
                  }
                >
                  {categoriesTooMany
                    ? `Son ${categoryList.length}: el máximo es ${BLOG_MAX_CATEGORIES}. Quita alguna.`
                    : `Separadas por comas, máximo ${BLOG_MAX_CATEGORIES}.`}
                </p>
              </div>
            </div>
            <div className="space-y-1">
              <Label>Resumen</Label>
              <Textarea
                value={excerpt}
                onChange={(e) => setExcerpt(e.target.value)}
                rows={2}
                maxLength={500}
                placeholder="Se muestra en el listado del blog."
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="blog-post-content">Contenido (Markdown)</Label>
              <BlogFormatToolbar onInline={formatInline} onLines={formatLines} />
              <div className="flex flex-wrap gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setInsert({ kind: 'link', text: selectedText() })}
                >
                  <Link2 className="mr-1 h-4 w-4" /> Enlace
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setInsert({ kind: 'button', text: selectedText() })}
                >
                  <MousePointerClick className="mr-1 h-4 w-4" /> Botón
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setImageOpen(true)}
                >
                  <ImageIcon className="mr-1 h-4 w-4" /> Imagen
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => insertText(`\n${TABLE_TEMPLATE}\n`, true)}
                >
                  <Table2 className="mr-1 h-4 w-4" /> Tabla
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setComparisonOpen(true)}
                >
                  <Columns3 className="mr-1 h-4 w-4" /> Comparativa
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setVideoOpen(true)}
                >
                  <Video className="mr-1 h-4 w-4" /> Vídeo
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setFaqOpen(true)}>
                  <HelpCircle className="mr-1 h-4 w-4" /> Preguntas
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setCallout({ text: selectedText() })}
                >
                  <MessageSquareWarning className="mr-1 h-4 w-4" /> Destacado
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="outline" size="sm">
                      <Megaphone className="mr-1 h-4 w-4" /> Llamada a la acción
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    {BLOG_CTA_MENU.map((item) => (
                      <DropdownMenuItem
                        key={item.kind}
                        onSelect={() => setCtaKind(item.kind)}
                        className="flex-col items-start gap-0"
                      >
                        <span>{item.label}</span>
                        <span className="text-xs text-muted-foreground">{item.hint}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" variant="outline" size="sm">
                      <Puzzle className="mr-1 h-4 w-4" /> Widget
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    {BLOG_WIDGETS.map((w: BlogWidget) => (
                      <DropdownMenuItem key={w} onSelect={() => insertText(widgetBlock(w), true)}>
                        {BLOG_WIDGET_LABELS[w]}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <Textarea
                id="blog-post-content"
                ref={editorRef}
                value={contentMarkdown}
                onChange={(e) => setContentMarkdown(e.target.value)}
                onKeyDown={onEditorKeyDown}
                onPaste={onEditorPaste}
                onDrop={onEditorDrop}
                rows={14}
                maxLength={50_000}
                className="font-mono text-xs"
                placeholder={'## Título\n\nTexto con **negrita**, listas y enlaces.'}
                aria-describedby="blog-post-content-help"
              />
              {uploading > 0 && (
                <p className="flex items-center gap-1 text-xs text-muted-foreground" role="status">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {uploading === 1 ? 'Subiendo una imagen…' : `Subiendo ${uploading} imágenes…`}
                </p>
              )}
              {missingAlt.length > 0 && altQueue.length === 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
                  <span>
                    {missingAlt.length === 1
                      ? 'Una imagen no tiene descripción'
                      : `${missingAlt.length} imágenes no tienen descripción`}{' '}
                    (la necesitan Google y quien usa un lector de pantalla).
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setAltQueue(missingAlt)}
                  >
                    Describir
                  </Button>
                </div>
              )}
              <p id="blog-post-content-help" className="text-xs text-muted-foreground">
                Puedes arrastrar o pegar imágenes en el texto. Los botones, widgets, tablas, vídeos,
                preguntas y recuadros van en líneas propias. En una tabla, cada fila es una línea y
                las columnas se separan con «|»; la segunda línea (----) separa la cabecera. Lectura
                estimada: {readMinutes} min.
              </p>
              <label className="flex items-start gap-2 pt-1 text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={showToc}
                  onCheckedChange={(v) => setShowToc(v === true)}
                />
                <span>
                  Mostrar índice al principio
                  <span className="block text-xs text-muted-foreground">
                    Sale con {BLOG_TOC_MIN_H2} subtítulos (##) o más; ahora tiene {h2Count}.
                  </span>
                </span>
              </label>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Título SEO (opcional)</Label>
                <Input
                  value={seoTitle}
                  onChange={(e) => setSeoTitle(e.target.value)}
                  maxLength={160}
                />
              </div>
              <div className="space-y-1">
                <Label>Meta description (opcional)</Label>
                <Input
                  value={seoDescription}
                  onChange={(e) => setSeoDescription(e.target.value)}
                  maxLength={300}
                />
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-dashed p-3">
              <p className="text-sm font-medium">Portada</p>
              {!current ? (
                <p className="text-xs text-muted-foreground">
                  Podrás subir una portada en cuanto crees la entrada.
                </p>
              ) : (
                <>
                  {current.coverImageUrl ? (
                    <div className="group relative aspect-video w-full max-w-xs overflow-hidden rounded-md border">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={current.coverImageUrl}
                        alt={coverImageAlt || title}
                        className="h-full w-full object-cover"
                      />
                      <button
                        type="button"
                        onClick={removeCover}
                        disabled={setCover.isPending}
                        className="absolute right-1 top-1 rounded bg-black/60 p-1 text-white opacity-0 transition group-hover:opacity-100"
                        aria-label="Quitar portada"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">Sin portada.</p>
                  )}
                  {current.coverImageUrl && (
                    <p className="break-all text-xs text-muted-foreground">
                      Fichero: {current.coverImageUrl.split('/').pop()}
                    </p>
                  )}
                  <div className="space-y-1">
                    <Label className="text-xs">Nombre del archivo al subir</Label>
                    <Input
                      value={coverFileName}
                      onChange={(e) => setCoverFileName(e.target.value)}
                      onBlur={() => setCoverFileName((v) => blogImageFileName(v))}
                      placeholder="si lo dejas vacío, el del fichero que subas"
                      maxLength={80}
                    />
                  </div>
                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="hidden"
                    onChange={onPickCover}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => fileRef.current?.click()}
                    disabled={uploadCover.isPending}
                  >
                    {uploadCover.isPending ? (
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                    ) : (
                      <ImagePlus className="mr-1 h-4 w-4" />
                    )}
                    {current.coverImageUrl ? 'Cambiar' : 'Subir'} portada
                  </Button>
                </>
              )}
              <div className="space-y-1">
                <Label className="text-xs">Texto alternativo (lo lee Google)</Label>
                <Input
                  value={coverImageAlt}
                  onChange={(e) => setCoverImageAlt(e.target.value)}
                  maxLength={200}
                  placeholder={title ? `Si lo dejas vacío: «${title}»` : 'Describe la imagen'}
                />
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-dashed p-3">
              <p className="text-sm font-medium">Entradas relacionadas</p>
              <p className="text-xs text-muted-foreground">
                Salen al final como «Te puede interesar» (hasta {MAX_RELATED}). Si no eliges
                ninguna, salen las últimas publicadas.
              </p>
              {others.length === 0 ? (
                <p className="text-xs text-muted-foreground">No hay otras entradas todavía.</p>
              ) : (
                <ul className="max-h-40 space-y-1 overflow-y-auto">
                  {others.map((p) => {
                    const checked = relatedPostIds.includes(p.id);
                    return (
                      <li key={p.id}>
                        <label className="flex items-center gap-2 text-sm">
                          <Checkbox
                            checked={checked}
                            disabled={!checked && relatedPostIds.length >= MAX_RELATED}
                            onCheckedChange={() => toggleRelated(p.id)}
                          />
                          <span className="truncate">{p.title}</span>
                          {!p.isPublished && (
                            <span className="text-xs text-muted-foreground">(borrador)</span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <BlogPublishFields
              mode={mode}
              onMode={setMode}
              date={scheduleDate}
              time={scheduleTime}
              onDate={setScheduleDate}
              onTime={setScheduleTime}
              timeZone={timeZone}
              scheduledIso={scheduledIso}
            />
          </div>

          <div className="space-y-1">
            <Label className="text-muted-foreground">Vista previa</Label>
            <div className="max-h-[720px] overflow-y-auto rounded-md border p-4">
              {contentMarkdown.trim() ? (
                // La vista previa usa los textos de la web pública (índice, recuadros…).
                <NextIntlClientProvider
                  locale="es-ES"
                  timeZone="Europe/Madrid"
                  messages={PREVIEW_MESSAGES}
                >
                  <BlogContent
                    markdown={contentMarkdown}
                    ctx={{
                      tenantSlug: me.data?.tenant.slug ?? '',
                      locale: 'es',
                      customDomain: null,
                      webTemplate: 'default',
                    }}
                    brandColor={me.data?.tenant.brandColor ?? null}
                    landing={null}
                    showToc={showToc}
                    endCta={blogSettings.data?.endCta ?? null}
                  />
                </NextIntlClientProvider>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Escribe contenido para ver la vista previa.
                </p>
              )}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => void requestOpenChange(false)}
            disabled={pending}
          >
            {saved && !post ? 'Cerrar' : 'Cancelar'}
          </Button>
          <Button
            onClick={submit}
            disabled={
              pending ||
              uploading > 0 ||
              !title.trim() ||
              !contentMarkdown.trim() ||
              !scheduleOk ||
              categoriesTooMany
            }
          >
            {pending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {current ? 'Guardar' : 'Crear'}
          </Button>
        </DialogFooter>

        {imageOpen && (
          <InsertImageDialog
            open
            onOpenChange={setImageOpen}
            onInsert={(markdown) => insertText(markdown, true)}
          />
        )}
        {altQueue[0] && (
          <InsertImageDialog
            key={altQueue[0]}
            open
            initialUrl={altQueue[0]}
            onOpenChange={(o) => {
              if (!o) setAltQueue((q) => q.slice(1));
            }}
            onInsert={(markdown) => describeImage(altQueue[0]!, markdown)}
          />
        )}
        {ctaKind && (
          <InsertCtaDialog
            key={ctaKind}
            kind={ctaKind}
            open
            currentPostId={current?.id}
            onOpenChange={(o) => !o && setCtaKind(null)}
            onInsert={(markdown) => insertText(markdown, true)}
          />
        )}
        {videoOpen && (
          <InsertVideoDialog
            open
            onOpenChange={setVideoOpen}
            onInsert={(url) => insertText(videoBlock(url), true)}
          />
        )}
        {faqOpen && (
          <InsertFaqDialog
            open
            onOpenChange={setFaqOpen}
            onInsert={(items, withHeading) =>
              insertText(
                `${withHeading ? '## Preguntas frecuentes\n\n' : ''}${faqBlock(items)}`,
                true,
              )
            }
          />
        )}
        {callout && (
          <InsertCalloutDialog
            open
            initialText={callout.text}
            onOpenChange={(o) => !o && setCallout(null)}
            onInsert={(kind, text) => insertText(calloutBlock(kind, text), true)}
          />
        )}
        {comparisonOpen && (
          <InsertComparisonDialog
            open
            onOpenChange={setComparisonOpen}
            onInsert={(columns) => insertText(comparisonBlock(columns), true)}
          />
        )}
        {insert && (
          <InsertTargetDialog
            kind={insert.kind}
            open
            onOpenChange={(o) => !o && setInsert(null)}
            initialText={insert.text}
            currentPostId={current?.id}
            onInsert={(text, href) =>
              insert.kind === 'link'
                ? insertText(`[${text.replace(/[[\]]/g, '')}](${href})`, false)
                : insertText(buttonBlock(text, href), true)
            }
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
