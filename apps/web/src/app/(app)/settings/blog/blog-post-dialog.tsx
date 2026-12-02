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
  parseBlogCategoriesText,
  widgetBlock,
  type BlogPostDraftDto,
  type BlogPostDto,
  type BlogWidget,
} from '@storageos/shared';
import { ImagePlus, Loader2, Megaphone, Puzzle, Trash2 } from 'lucide-react';
import { NextIntlClientProvider } from 'next-intl';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { BlogAiDraft } from './blog-ai-draft';
import { BLOG_CTA_MENU, InsertCtaDialog, type BlogCtaKind } from './blog-cta-dialogs';
import { InsertTargetDialog } from './blog-insert-dialogs';
import { BlogPublishFields, type BlogPublishMode } from './blog-publish-fields';

import { BlogContent } from '@/app/(public)/s/[slug]/blog/blog-content';
import esPublicWeb from '@/app/(public)/s/[slug]/i18n/es.json';
import { BlogDraftOffer } from '@/components/blog/blog-draft-offer';
import { BlogMarkdownEditor } from '@/components/blog/blog-markdown-editor';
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
  useBlogDraftBackup,
  type BlogEditorDraft,
} from '@/lib/blog/editor-draft';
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
/** Textos de la web pública que usa la vista previa (índice, recuadros, vídeo). */
const PREVIEW_MESSAGES = {
  publicWeb: { blog: esPublicWeb.publicWeb.blog, common: esPublicWeb.publicWeb.common },
};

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
  const [ctaKind, setCtaKind] = useState<BlogCtaKind | null>(null);
  // Imágenes arrastradas o pegadas que se están subiendo (no se puede guardar mientras).
  const [uploading, setUploading] = useState(0);

  const current = saved ?? post ?? null;
  const readMinutes = blogReadingMinutes(contentMarkdown);
  const h2Count = blogHeadingsByBlock(contentMarkdown)
    .flat()
    .filter((h) => h.level === 2).length;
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
  const backup = useBlogDraftBackup({
    open,
    draftKey,
    initialKey: blogDraftKey(post?.id),
    saved: {
      title: post?.title ?? '',
      slug: post?.slug ?? '',
      excerpt: post?.excerpt ?? '',
      contentMarkdown: post?.contentMarkdown ?? '',
      seoTitle: post?.seoTitle ?? '',
      seoDescription: post?.seoDescription ?? '',
      coverImageAlt: post?.coverImageAlt ?? '',
      authorName: post?.authorName ?? '',
      categoriesText: (post?.categories ?? []).join(', '),
      showToc: post?.showToc ?? true,
    },
    fields: {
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
    },
    dirty,
  });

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
    backup.dismiss();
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

        {backup.offer && (
          <BlogDraftOffer
            draft={backup.offer}
            onRecover={recoverDraft}
            onDiscard={backup.discard}
          />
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
              <BlogMarkdownEditor
                id="blog-post-content"
                value={contentMarkdown}
                onChange={setContentMarkdown}
                uploadImage={(file) => uploadImage.mutateAsync(file)}
                maxLength={50_000}
                tableTemplate={TABLE_TEMPLATE}
                placeholder={'## Título\n\nTexto con **negrita**, listas y enlaces.'}
                onUploadingChange={setUploading}
                renderTargetDialog={({ kind, initialText, onClose, onInsert }) => (
                  <InsertTargetDialog
                    kind={kind}
                    open
                    onOpenChange={(o) => !o && onClose()}
                    initialText={initialText}
                    currentPostId={current?.id}
                    onInsert={onInsert}
                  />
                )}
                extraTools={({ insertText }) => (
                  <>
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
                          <DropdownMenuItem
                            key={w}
                            onSelect={() => insertText(widgetBlock(w), true)}
                          >
                            {BLOG_WIDGET_LABELS[w]}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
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
                  </>
                )}
                help={
                  <>
                    Puedes arrastrar o pegar imágenes en el texto. Los botones, widgets, tablas,
                    vídeos, preguntas y recuadros van en líneas propias. En una tabla, cada fila es
                    una línea y las columnas se separan con «|»; la segunda línea (----) separa la
                    cabecera. Lectura estimada: {readMinutes} min.
                  </>
                }
              />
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
      </DialogContent>
    </Dialog>
  );
}
