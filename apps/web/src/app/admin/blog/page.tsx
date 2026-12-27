'use client';

import {
  BLOG_MAX_CATEGORIES,
  BLOG_TOC_MIN_H2,
  PLATFORM_BLOG_MAX_RELATED,
  blogHeadingsByBlock,
  blogImageFileName,
  blogReadingMinutes,
  parseBlogCategoriesText,
  type CreatePlatformBlogPostInput,
  type PlatformBlogPostDto,
  type PlatformBlogPostListItemDto,
  type PlatformBlogPostSearchDto,
  type PlatformBlogPostStatsDto,
  type PlatformBlogSearchStatsDto,
} from '@storageos/shared';
import {
  Eye,
  ExternalLink,
  History,
  ImagePlus,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { PlatformBlogExtraTools, PlatformInsertTargetDialog } from './platform-blog-editor-tools';
import { PlatformBlogPublishCheck } from './platform-blog-publish-check';
import { PlatformBlogSettingsCard } from './platform-blog-settings-card';
import { PlatformBlogVersionsDialog } from './platform-blog-versions-dialog';

import {
  BlogPublishFields,
  type BlogPublishMode,
} from '@/app/(app)/settings/blog/blog-publish-fields';
import { AdminError } from '@/components/admin/admin-error';
import { BlogDraftOffer } from '@/components/blog/blog-draft-offer';
import { BlogMarkdownEditor } from '@/components/blog/blog-markdown-editor';
import { useConfirm } from '@/components/confirm-provider';
import { PLATFORM_BLOG, PlatformBlogContent } from '@/components/marketing/platform-blog-content';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { adminApiFetch } from '@/lib/admin/api';
import {
  useAdminPlatformBlogPosts,
  useDeletePlatformBlogPost,
  usePlatformBlogPreviewLink,
  usePlatformBlogSearchStats,
  usePlatformBlogSettings,
  usePlatformBlogStats,
  useRemovePlatformBlogCover,
  useSavePlatformBlogPost,
  useUploadPlatformBlogCover,
  useUploadPlatformBlogImage,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import {
  blogDraftKey,
  clearBlogDraft,
  useBlogDraftBackup,
  type BlogDraftFields,
  type BlogEditorDraft,
} from '@/lib/blog/editor-draft';
import { formatDate, formatNumber } from '@/lib/format';
import {
  formatZonedDateTime,
  isoToZonedDateTime,
  zonedDateTimeToIso,
} from '@/lib/promo-landings/dates';
import { useUnsavedChangesGuard } from '@/lib/unsaved-changes';

/** El blog de TrasterOS se programa en la hora de España. */
const TIME_ZONE = 'Europe/Madrid';

const SITE = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://trasteros.pro').replace(/\/$/, '');

/** Tabla de ejemplo que inserta el botón «Tabla». */
const TABLE_TEMPLATE = [
  '| Concepto | Hoja de cálculo | TrasterOS |',
  '| --- | --- | --- |',
  '| Cobros | A mano cada mes | Automáticos |',
  '| Facturas | Sin Veri*Factu | Con Veri*Factu |',
].join('\n');

interface FormState {
  title: string;
  slug: string;
  excerpt: string;
  contentMarkdown: string;
  seoTitle: string;
  seoDescription: string;
  coverImageAlt: string;
  authorName: string;
  /** Categorías separadas por comas (máximo 3). */
  categoriesText: string;
  showToc: boolean;
  /** Entradas relacionadas elegidas a mano (vacío = las 3 últimas publicadas). */
  relatedPostIds: string[];
  mode: BlogPublishMode;
  scheduleDate: string;
  scheduleTime: string;
  /** Día de publicación que ve el lector (solo en entradas ya publicadas). */
  publishedDate: string;
}

const EMPTY: FormState = {
  title: '',
  slug: '',
  excerpt: '',
  contentMarkdown: '',
  seoTitle: '',
  seoDescription: '',
  coverImageAlt: '',
  authorName: '',
  categoriesText: '',
  showToc: true,
  relatedPostIds: [],
  mode: 'draft',
  scheduleDate: '',
  scheduleTime: '09:00',
  publishedDate: '',
};

function toForm(p: PlatformBlogPostDto): FormState {
  const schedule = isoToZonedDateTime(p.publishAt, TIME_ZONE);
  return {
    title: p.title,
    slug: p.slug,
    excerpt: p.excerpt ?? '',
    contentMarkdown: p.contentMarkdown,
    seoTitle: p.seoTitle ?? '',
    seoDescription: p.seoDescription ?? '',
    coverImageAlt: p.coverImageAlt ?? '',
    authorName: p.authorName ?? '',
    categoriesText: p.categories.join(', '),
    showToc: p.showToc,
    relatedPostIds: p.relatedPostIds ?? [],
    mode: p.isPublished ? 'now' : p.publishAt ? 'schedule' : 'draft',
    scheduleDate: schedule.date,
    scheduleTime: schedule.time || '09:00',
    publishedDate: isoToZonedDateTime(p.publishedAt, TIME_ZONE).date,
  };
}

/** Abre la entrada en la web como la vería el lector (enlace de 30 minutos, sin publicarla). */
function usePreview() {
  const link = usePlatformBlogPreviewLink();
  async function open(id: string) {
    // La pestaña se abre ya (en el clic) para que el navegador no la bloquee.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const { url } = await link.mutateAsync(id);
      if (tab) tab.location.href = url;
      else window.open(url, '_blank', 'noopener');
    } catch (err) {
      tab?.close();
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir la vista previa.');
    }
  }
  return { open, pending: link.isPending };
}

/** Blog de trasteros.pro: guías para captar a quien busca cómo gestionar trasteros. */
export default function AdminPlatformBlogPage() {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const posts = useAdminPlatformBlogPosts();
  const remove = useDeletePlatformBlogPost();
  const preview = usePreview();
  const [editing, setEditing] = useState<PlatformBlogPostDto | 'new' | null>(null);
  const [statsDays, setStatsDays] = useState<30 | 90>(30);
  const stats = usePlatformBlogStats(statsDays);
  const statsBy = new Map((stats.data?.posts ?? []).map((st) => [st.postId, st]));
  const search = usePlatformBlogSearchStats(statsDays);
  const searchBy = new Map((search.data?.posts ?? []).map((st) => [st.postId, st]));
  const [opening, setOpening] = useState<string | null>(null);

  /** La lista no trae el texto: al abrir se pide la entrada tal como está ahora. */
  async function openEditor(id: string) {
    setOpening(id);
    try {
      setEditing(await adminApiFetch<PlatformBlogPostDto>(`/admin/platform/blog/${id}`));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir la entrada.');
    } finally {
      setOpening(null);
    }
  }

  // `/admin/blog?post=<id>` (el enlace de «pasar a borrador» del SEO) abre la entrada.
  useEffect(() => {
    const url = new URL(window.location.href);
    const id = url.searchParams.get('post');
    if (!id) return;
    url.searchParams.delete('post');
    window.history.replaceState(window.history.state, '', url);
    void openEditor(id);
    // Solo al entrar en la página.
  }, []);

  async function onDelete(p: PlatformBlogPostListItemDto) {
    if (
      !(await confirm({ title: `¿Borrar «${p.title}»? No se puede deshacer.`, destructive: true }))
    )
      return;
    try {
      await remove.mutateAsync(p.id);
      toast.success('Entrada borrada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo borrar.');
    }
  }

  // Con la lista ya cargada, un refresco fallido no quita la página (ni el editor abierto).
  if (posts.isError && !posts.data) return <AdminError onRetry={() => void posts.refetch()} />;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Blog de TrasterOS</h1>
          <p className="text-sm text-muted-foreground">
            Guías en trasteros.pro/blog para quien busca cómo montar o gestionar un negocio de
            trasteros. Solo se ven las publicadas; al final de cada una sale la tarjeta de abajo y
            la sección para pedir una demo.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button asChild size="sm" variant="outline">
              <Link href="/admin/blog/import">
                <Upload className="mr-1 size-4" />
                Importar
              </Link>
            </Button>
          )}
          <Button size="sm" onClick={() => setEditing('new')} disabled={!canEdit}>
            <Plus className="mr-1 size-4" />
            Nueva entrada
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>Lo que trae cada entrada en los últimos</span>
        <div className="flex gap-1" role="group" aria-label="Periodo">
          {([30, 90] as const).map((d) => (
            <Button
              key={d}
              type="button"
              size="sm"
              variant={statsDays === d ? 'default' : 'outline'}
              className="h-7 px-2 text-xs"
              aria-pressed={statsDays === d}
              onClick={() => setStatsDays(d)}
            >
              {d} días
            </Button>
          ))}
        </div>
        <span>
          (las visitas están en Google Analytics: trasteros.pro no tiene medición propia de páginas)
        </span>
      </div>

      <SearchSummary data={search.data} failed={search.isError} />

      {posts.isError && (
        <p role="alert" className="text-sm text-destructive">
          No se ha podido actualizar la lista.{' '}
          <button type="button" className="underline" onClick={() => void posts.refetch()}>
            Reintentar
          </button>
        </p>
      )}

      {posts.isLoading ? (
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      ) : (posts.data ?? []).length === 0 ? (
        <p className="text-sm text-muted-foreground">Aún no hay entradas.</p>
      ) : (
        <div className="space-y-2">
          {(posts.data ?? []).map((p) => (
            <Card key={p.id}>
              <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-medium">{p.title}</p>
                    {p.isPublished ? (
                      <Badge>Publicada</Badge>
                    ) : p.publishAt ? (
                      <Badge variant="secondary">Programada</Badge>
                    ) : (
                      <Badge variant="outline">Borrador</Badge>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">
                    /blog/{p.slug}
                    {p.isPublished && p.publishedAt
                      ? ` · publicada el ${formatDate(p.publishedAt)}`
                      : ''}
                    {!p.isPublished && p.publishAt
                      ? ` · se publica el ${formatZonedDateTime(p.publishAt, TIME_ZONE)}`
                      : ''}
                    {p.categories.length > 0 ? ` · ${p.categories.join(', ')}` : ''}
                  </p>
                  {p.isPublished && <PostStats stats={statsBy.get(p.id) ?? null} />}
                  {p.isPublished && search.data?.status === 'ok' && (
                    <PostSearch data={searchBy.get(p.id) ?? null} />
                  )}
                </div>
                <div className="flex shrink-0 gap-1">
                  {!p.isPublished && (
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Vista previa en la web"
                      title="Vista previa en la web"
                      disabled={preview.pending}
                      onClick={() => void preview.open(p.id)}
                    >
                      <Eye className="size-4" />
                    </Button>
                  )}
                  {p.isPublished && (
                    <Button asChild size="icon" variant="ghost" aria-label="Ver en la web">
                      <a href={`${SITE}/blog/${p.slug}`} target="_blank" rel="noopener noreferrer">
                        <ExternalLink className="size-4" />
                      </a>
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Editar"
                    disabled={opening !== null}
                    onClick={() => void openEditor(p.id)}
                  >
                    {opening === p.id ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Pencil className="size-4" />
                    )}
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Borrar"
                    disabled={!canEdit}
                    onClick={() => void onDelete(p)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <PlatformBlogSettingsCard canEdit={canEdit} />

      {editing && (
        <PostDialog
          key={editing === 'new' ? 'new' : editing.id}
          post={editing === 'new' ? null : editing}
          canEdit={canEdit}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/** Clics, formularios y altas de una entrada (las visitas están en Google Analytics). */
function PostStats({ stats }: { stats: PlatformBlogPostStatsDto | null }) {
  if (!stats) return null;
  return (
    <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {(
        [
          ['Clics en botones', stats.ctaClicks],
          ['Formularios', stats.leads],
          ['Altas', stats.signups],
        ] as const
      ).map(([label, value]) => (
        <div key={label} className="flex gap-1">
          <dt>{label}:</dt>
          <dd className="font-medium text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** De cuándo son las cifras de Google, o por qué no hay. */
function SearchSummary({
  data,
  failed,
}: {
  data: PlatformBlogSearchStatsDto | undefined;
  failed: boolean;
}) {
  if (failed) {
    return (
      <p className="text-xs text-muted-foreground">No se han podido cargar las cifras de Google.</p>
    );
  }
  if (!data) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {data.status === 'ok' && data.from && data.to ? (
        `Google: datos de Search Console del ${formatDate(data.from)} al ${formatDate(data.to)}.`
      ) : (
        <>
          {data.status === 'no_project'
            ? 'Sin cifras de Google: trasteros.pro no está conectado a Search Console. '
            : 'Sin cifras de Google todavía: Search Console aún no ha descargado datos. '}
          <Link className="underline" href="/admin/seo">
            Ver en SEO → Proyectos
          </Link>
        </>
      )}
    </p>
  );
}

/** Clics, apariciones, posición y búsquedas de una entrada en Google. */
function PostSearch({ data }: { data: PlatformBlogPostSearchDto | null }) {
  if (!data) {
    return (
      <p className="mt-1 text-xs text-muted-foreground">Google: no ha salido en este periodo.</p>
    );
  }
  const position = data.position === null ? '—' : formatNumber(data.position, 1);
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      <p>
        Google: <span className="font-medium text-foreground">{formatNumber(data.clicks, 0)}</span>{' '}
        {data.clicks === 1 ? 'clic' : 'clics'} ·{' '}
        <span className="font-medium text-foreground">{formatNumber(data.impressions, 0)}</span>{' '}
        {data.impressions === 1 ? 'aparición' : 'apariciones'} · posición media{' '}
        <span className="font-medium text-foreground">{position}</span>
      </p>
      {data.queries.length > 0 && (
        <details>
          <summary className="cursor-pointer">Con qué búsquedas</summary>
          <ul className="mt-1 space-y-0.5">
            {data.queries.map((q) => (
              <li key={q.query} className="break-words">
                «{q.query}»: {formatNumber(q.clicks, 0)} {q.clicks === 1 ? 'clic' : 'clics'},{' '}
                {formatNumber(q.impressions, 0)} apariciones, posición{' '}
                {q.position === null ? '—' : formatNumber(q.position, 1)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** Lo que se copia en el navegador de una entrada (sin la hora). */
function draftFieldsOf(f: FormState, contentMarkdown: string): BlogDraftFields {
  return {
    title: f.title,
    slug: f.slug,
    excerpt: f.excerpt,
    contentMarkdown,
    seoTitle: f.seoTitle,
    seoDescription: f.seoDescription,
    coverImageAlt: f.coverImageAlt,
    authorName: f.authorName,
    categoriesText: f.categoriesText,
    showToc: f.showToc,
  };
}

function PostDialog({
  post,
  canEdit,
  onClose,
}: {
  post: PlatformBlogPostDto | null;
  canEdit: boolean;
  onClose: () => void;
}) {
  const ask = useConfirm();
  const save = useSavePlatformBlogPost();
  const upload = useUploadPlatformBlogCover();
  const uploadImage = useUploadPlatformBlogImage();
  const removeCover = useRemovePlatformBlogCover();
  const settings = usePlatformBlogSettings();
  const allPosts = useAdminPlatformBlogPosts();
  const initial = post ? toForm(post) : EMPTY;
  const [form, setForm] = useState<FormState>(initial);
  // El texto va aparte: el editor lo cambia con funciones (imágenes que se suben…).
  const [contentMarkdown, setContentMarkdown] = useState(initial.contentMarkdown);
  const [current, setCurrent] = useState<PlatformBlogPostDto | null>(post);
  const [uploading, setUploading] = useState(0);
  const [coverFileName, setCoverFileName] = useState('');
  const webPreview = usePreview();
  const [history, setHistory] = useState(false);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) =>
    setForm((f) => ({ ...f, [k]: v }));
  const otherPosts = (allPosts.data ?? []).filter((p) => p.id !== current?.id);
  const toggleRelated = (id: string) =>
    setForm((f) => ({
      ...f,
      relatedPostIds: f.relatedPostIds.includes(id)
        ? f.relatedPostIds.filter((x) => x !== id)
        : f.relatedPostIds.length >= PLATFORM_BLOG_MAX_RELATED
          ? f.relatedPostIds
          : [...f.relatedPostIds, id],
    }));
  const categoryList = parseBlogCategoriesText(form.categoriesText);
  const categoriesTooMany = categoryList.length > BLOG_MAX_CATEGORIES;
  const scheduledIso =
    form.mode === 'schedule'
      ? zonedDateTimeToIso(form.scheduleDate, form.scheduleTime, TIME_ZONE)
      : null;
  const scheduleOk =
    form.mode !== 'schedule' || (!!scheduledIso && new Date(scheduledIso).getTime() > Date.now());
  const readMinutes = blogReadingMinutes(contentMarkdown, PLATFORM_BLOG);
  const h2Count = blogHeadingsByBlock(contentMarkdown, PLATFORM_BLOG)
    .flat()
    .filter((h) => h.level === 2).length;

  const savedForm = current ? toForm(current) : EMPTY;
  const savedFields = draftFieldsOf(savedForm, savedForm.contentMarkdown);
  const fields = draftFieldsOf(form, contentMarkdown);
  const dirty =
    canEdit &&
    (JSON.stringify(fields) !== JSON.stringify(savedFields) ||
      form.mode !== savedForm.mode ||
      JSON.stringify(form.relatedPostIds) !== JSON.stringify(savedForm.relatedPostIds) ||
      form.publishedDate !== savedForm.publishedDate ||
      (form.mode === 'schedule' && scheduledIso !== (current?.publishAt ?? null)));
  const draftKey = blogDraftKey(current?.id, 'platform');
  // Salir de la página (o recargarla) con cambios sin guardar también avisa.
  useUnsavedChangesGuard(dirty);
  const initialFields = draftFieldsOf(initial, initial.contentMarkdown);
  const backup = useBlogDraftBackup({
    open: canEdit,
    draftKey,
    initialKey: blogDraftKey(post?.id, 'platform'),
    saved: initialFields,
    fields,
    dirty,
  });

  function recoverDraft(d: BlogEditorDraft) {
    setForm((f) => ({
      ...f,
      title: d.title,
      slug: d.slug,
      excerpt: d.excerpt,
      seoTitle: d.seoTitle,
      seoDescription: d.seoDescription,
      coverImageAlt: d.coverImageAlt,
      authorName: d.authorName,
      categoriesText: d.categoriesText,
      showToc: d.showToc,
    }));
    setContentMarkdown(d.contentMarkdown);
    backup.dismiss();
  }

  async function requestClose() {
    if (dirty && !save.isPending) {
      const ok = await ask({
        title: '¿Cerrar sin guardar?',
        description: 'Perderás los cambios que no has guardado.',
        confirmLabel: 'Cerrar sin guardar',
        destructive: true,
      });
      if (!ok) return;
      clearBlogDraft(draftKey);
    }
    onClose();
  }

  async function onSave() {
    if (categoriesTooMany) {
      toast.error(`Máximo ${BLOG_MAX_CATEGORIES} categorías.`);
      return;
    }
    if (!scheduleOk) {
      toast.error('Elige un día y una hora futuros para programarla.');
      return;
    }
    const input: CreatePlatformBlogPostInput = {
      title: form.title.trim(),
      slug: form.slug.trim(),
      excerpt: form.excerpt.trim(),
      contentMarkdown,
      seoTitle: form.seoTitle.trim(),
      seoDescription: form.seoDescription.trim(),
      coverImageAlt: form.coverImageAlt.trim(),
      authorName: form.authorName.trim(),
      categories: categoryList,
      showToc: form.showToc,
      relatedPostIds: form.relatedPostIds,
      isPublished: form.mode === 'now',
      // Programada: borrador hasta la fecha; en otro caso, sin programar.
      publishAt: form.mode === 'schedule' ? scheduledIso : null,
    };
    if (!input.title || !input.contentMarkdown.trim()) {
      toast.error('Pon el título y el texto.');
      return;
    }
    try {
      const saved = current
        ? await saveExisting(current, input)
        : await save.mutateAsync({ input });
      if (!saved) return;
      clearBlogDraft(draftKey, blogDraftKey(saved.id, 'platform'));
      setCurrent(saved);
      const next = toForm(saved);
      setForm(next);
      setContentMarkdown(next.contentMarkdown);
      toast.success(
        saved.isPublished
          ? 'Guardada y publicada.'
          : saved.publishAt
            ? `Programada para el ${formatZonedDateTime(saved.publishAt, TIME_ZONE)}.`
            : 'Guardada como borrador.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  /**
   * Guarda diciendo qué versión se estaba editando. Si ya no es la guardada
   * (otra pestaña, publicación programada) pregunta antes de pisarla; devuelve
   * null si se decide no guardar.
   */
  async function saveExisting(
    post: PlatformBlogPostDto,
    input: CreatePlatformBlogPostInput,
  ): Promise<PlatformBlogPostDto | null> {
    const dateChanged = form.mode === 'now' && form.publishedDate !== savedForm.publishedDate;
    // Se conserva la hora que tenía; si cae en el futuro (hoy), ahora mismo.
    const picked = dateChanged
      ? zonedDateTimeToIso(
          form.publishedDate,
          isoToZonedDateTime(post.publishedAt, TIME_ZONE).time || '09:00',
          TIME_ZONE,
        )
      : null;
    const publishedAt =
      picked && new Date(picked).getTime() > Date.now() ? new Date().toISOString() : picked;
    const body = { ...input, ...(publishedAt ? { publishedAt } : {}) };
    try {
      return await save.mutateAsync({
        id: post.id,
        input: { ...body, expectedUpdatedAt: post.updatedAt },
      });
    } catch (err) {
      if (!(err instanceof ApiError) || err.body.code !== 'blog_post_changed') throw err;
      const latest = await adminApiFetch<PlatformBlogPostDto>(`/admin/platform/blog/${post.id}`);
      const publishedMeanwhile = latest.isPublished && !post.isPublished;
      const ok = await ask({
        title: publishedMeanwhile
          ? 'La entrada se ha publicado mientras la editabas'
          : 'La entrada ha cambiado mientras la editabas',
        description: publishedMeanwhile
          ? 'Si guardas, sigue publicada y con tu versión. Si cancelas, no se guarda nada y tu texto sigue aquí.'
          : 'Alguien la guardó en otra pestaña. Si guardas, tu versión sustituye a esa. Si cancelas, no se guarda nada y tu texto sigue aquí.',
        confirmLabel: 'Guardar mi versión',
        destructive: true,
      });
      if (!ok) return null;
      return save.mutateAsync({
        id: post.id,
        input: {
          ...body,
          ...(publishedMeanwhile ? { isPublished: true, publishAt: null } : {}),
          expectedUpdatedAt: latest.updatedAt,
        },
      });
    }
  }

  async function onCover(file: File | undefined) {
    if (!file || !current) return;
    // Sin nombre escrito, el del fichero (o el título): Google también lee el nombre.
    const fileName =
      blogImageFileName(coverFileName) ||
      blogImageFileName(file.name) ||
      blogImageFileName(form.title);
    setCoverFileName(fileName);
    try {
      setCurrent(await upload.mutateAsync({ id: current.id, file, fileName }));
      toast.success('Portada subida.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo subir la imagen.');
    }
  }

  const seoTitleLength = (form.seoTitle || `${form.title} | TrasterOS`).length;
  const seoDescLength = (form.seoDescription || form.excerpt).length;

  return (
    <Dialog open onOpenChange={(o) => !o && void requestClose()}>
      <DialogContent className="max-h-[90vh] max-w-6xl overflow-y-auto">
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
        {!canEdit && (
          <p className="rounded-md border bg-muted/40 p-3 text-sm text-muted-foreground">
            Solo lectura: las entradas las escribe y publica el rol superadmin.
          </p>
        )}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <fieldset disabled={!canEdit} className="min-w-0 space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="pb-title">Título (H1)</Label>
              <Input
                id="pb-title"
                value={form.title}
                maxLength={200}
                onChange={(e) => set('title', e.target.value)}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pb-author">Autor (opcional)</Label>
                <Input
                  id="pb-author"
                  value={form.authorName}
                  maxLength={120}
                  onChange={(e) => set('authorName', e.target.value)}
                  placeholder="Si lo dejas vacío, no se muestra ninguno"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pb-categories">Categorías (opcional)</Label>
                <Input
                  id="pb-categories"
                  value={form.categoriesText}
                  onChange={(e) => set('categoriesText', e.target.value)}
                  placeholder="Impagos, Veri*Factu"
                  aria-invalid={categoriesTooMany}
                />
                <p
                  className={`text-xs ${categoriesTooMany ? 'text-destructive' : 'text-muted-foreground'}`}
                >
                  {categoriesTooMany
                    ? `Son ${categoryList.length}: el máximo es ${BLOG_MAX_CATEGORIES}. Quita alguna.`
                    : `Separadas por comas, máximo ${BLOG_MAX_CATEGORIES}. Salen en la entrada y como filtro del blog.`}
                </p>
              </div>
            </div>
            <div className="grid gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="pb-slug">Dirección</Label>
                <Input
                  id="pb-slug"
                  value={form.slug}
                  maxLength={120}
                  onChange={(e) => set('slug', e.target.value)}
                  placeholder="Se genera del título"
                />
                <p className="text-xs text-muted-foreground">
                  trasteros.pro/blog/{form.slug || '…'}
                </p>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pb-excerpt">Resumen</Label>
              <Textarea
                id="pb-excerpt"
                rows={3}
                value={form.excerpt}
                maxLength={500}
                onChange={(e) => set('excerpt', e.target.value)}
                placeholder="Dos o tres frases sobre lo que cuenta la entrada"
              />
              <p className="text-xs text-muted-foreground">
                Sale en el listado del blog y bajo el título, y es la descripción para Google y al
                compartir si no escribes una propia en «Google».
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pb-content">Texto (Markdown)</Label>
              <BlogMarkdownEditor
                id="pb-content"
                value={contentMarkdown}
                onChange={setContentMarkdown}
                uploadImage={(file) => uploadImage.mutateAsync(file)}
                maxLength={80_000}
                tableTemplate={TABLE_TEMPLATE}
                placeholder={'## Apartado\n\nTexto con **negrita**, listas y enlaces.'}
                disabled={!canEdit}
                onUploadingChange={setUploading}
                renderTargetDialog={({ kind, initialText, onClose: close, onInsert }) => (
                  <PlatformInsertTargetDialog
                    kind={kind}
                    initialText={initialText}
                    currentPostId={current?.id}
                    onClose={close}
                    onInsert={onInsert}
                  />
                )}
                extraTools={({ insertText }) => (
                  <PlatformBlogExtraTools insertText={insertText} currentPostId={current?.id} />
                )}
                help={
                  <>
                    Puedes arrastrar o pegar imágenes en el texto. Los botones, tarjetas, planes, la
                    calculadora, vídeos, preguntas y recuadros van en líneas propias. Enlaza otras
                    páginas con su dirección (por ejemplo, [la
                    calculadora](/calculadora-rentabilidad-trasteros)). Lectura estimada:{' '}
                    {readMinutes} min.
                  </>
                }
              />
              <label className="flex items-start gap-2 pt-1 text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={form.showToc}
                  onCheckedChange={(v) => set('showToc', v === true)}
                />
                <span>
                  Mostrar índice al principio
                  <span className="block text-xs text-muted-foreground">
                    Sale con {BLOG_TOC_MIN_H2} subtítulos (##) o más; ahora tiene {h2Count}.
                  </span>
                </span>
              </label>
            </div>

            <div className="space-y-2 rounded-lg border p-4">
              <p className="text-sm font-medium">Entradas relacionadas</p>
              <p className="text-xs text-muted-foreground">
                Salen al final de la entrada (hasta {PLATFORM_BLOG_MAX_RELATED}), en el orden en que
                las marcas. Enlazar entradas del mismo tema ayuda a Google y al lector. Si no eliges
                ninguna, salen las {PLATFORM_BLOG_MAX_RELATED} últimas publicadas.
              </p>
              {otherPosts.length === 0 ? (
                <p className="text-xs text-muted-foreground">No hay otras entradas todavía.</p>
              ) : (
                <ul className="max-h-48 space-y-1 overflow-y-auto">
                  {otherPosts.map((p) => {
                    const checked = form.relatedPostIds.includes(p.id);
                    const order = form.relatedPostIds.indexOf(p.id) + 1;
                    return (
                      <li key={p.id}>
                        <label className="flex items-center gap-2 text-sm">
                          <Checkbox
                            checked={checked}
                            disabled={
                              !canEdit ||
                              (!checked && form.relatedPostIds.length >= PLATFORM_BLOG_MAX_RELATED)
                            }
                            onCheckedChange={() => toggleRelated(p.id)}
                          />
                          <span className="truncate">{p.title}</span>
                          {checked && (
                            <span className="text-xs text-muted-foreground">({order}.º)</span>
                          )}
                          {!p.isPublished && (
                            <span className="text-xs text-muted-foreground">
                              (sin publicar: no sale hasta que se publique)
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="space-y-3 rounded-lg border p-4">
              <p className="text-sm font-medium">Google</p>
              <div className="space-y-1.5">
                <Label htmlFor="pb-seo-title">Título para Google</Label>
                <Input
                  id="pb-seo-title"
                  value={form.seoTitle}
                  maxLength={160}
                  onChange={(e) => set('seoTitle', e.target.value)}
                  placeholder={`${form.title || 'Título'} | TrasterOS`}
                />
                <p
                  className={`text-xs ${seoTitleLength > 65 ? 'text-amber-600' : 'text-muted-foreground'}`}
                >
                  {seoTitleLength} caracteres (Google muestra unos 60)
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pb-seo-desc">Descripción para Google</Label>
                <Textarea
                  id="pb-seo-desc"
                  rows={2}
                  value={form.seoDescription}
                  maxLength={300}
                  onChange={(e) => set('seoDescription', e.target.value)}
                  placeholder="Si no, el resumen"
                />
                <p
                  className={`text-xs ${seoDescLength > 160 ? 'text-amber-600' : 'text-muted-foreground'}`}
                >
                  {seoDescLength} caracteres (Google muestra unos 155)
                </p>
              </div>
            </div>

            <div className="space-y-3 rounded-lg border p-4">
              <p className="text-sm font-medium">Portada</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="pb-cover-file">Nombre del archivo al subir</Label>
                  <Input
                    id="pb-cover-file"
                    value={coverFileName}
                    maxLength={80}
                    onChange={(e) => setCoverFileName(e.target.value)}
                    placeholder={blogImageFileName(form.title) || 'trasteros-en-alquiler'}
                  />
                  <p className="text-xs text-muted-foreground">
                    Palabras que describan la foto, separadas por guiones. Si lo dejas vacío, el del
                    fichero que subas.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pb-alt">Texto alternativo (lo lee Google)</Label>
                  <Input
                    id="pb-alt"
                    value={form.coverImageAlt}
                    maxLength={200}
                    onChange={(e) => set('coverImageAlt', e.target.value)}
                    placeholder="Qué se ve en la foto. Si no, el título"
                  />
                  <p className="text-xs text-muted-foreground">
                    Describe la foto en una frase; también lo leen los lectores de pantalla.
                  </p>
                </div>
              </div>
              {!current ? (
                <p className="text-xs text-muted-foreground">
                  Guarda la entrada para subir la portada.
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  {current.coverImageUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={current.coverImageUrl}
                      alt=""
                      className="h-20 w-36 rounded-md border object-cover"
                    />
                  )}
                  <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-primary">
                    <ImagePlus className="size-4" aria-hidden />
                    {current.coverImageUrl ? 'Cambiar' : 'Subir imagen'} (JPG, PNG o WebP, 5 MB)
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="sr-only"
                      disabled={!canEdit || upload.isPending}
                      onChange={(e) => void onCover(e.target.files?.[0])}
                    />
                  </label>
                  {current.coverImageUrl && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!canEdit || removeCover.isPending}
                      onClick={() =>
                        void removeCover
                          .mutateAsync(current.id)
                          .then(setCurrent)
                          .catch(() => toast.error('No se pudo quitar.'))
                      }
                    >
                      Quitar
                    </Button>
                  )}
                  {upload.isPending && <Loader2 className="size-4 animate-spin" />}
                </div>
              )}
            </div>

            <PlatformBlogPublishCheck
              input={{
                title: form.title,
                excerpt: form.excerpt,
                contentMarkdown,
                seoTitle: form.seoTitle,
                seoDescription: form.seoDescription,
                hasCover: Boolean(current?.coverImageUrl),
                coverImageAlt: form.coverImageAlt,
              }}
            />

            <BlogPublishFields
              mode={form.mode}
              onMode={(m) => set('mode', m)}
              date={form.scheduleDate}
              time={form.scheduleTime}
              onDate={(d) => set('scheduleDate', d)}
              onTime={(t) => set('scheduleTime', t)}
              timeZone={TIME_ZONE}
              scheduledIso={scheduledIso}
              zoneNote="En la hora de España (Madrid)."
            />
            {form.mode === 'now' && current?.publishedAt && (
              <div className="space-y-1.5">
                <Label>Fecha de publicación</Label>
                <DateSelect
                  value={form.publishedDate}
                  onChange={(v) => v && set('publishedDate', v)}
                  max={isoToZonedDateTime(new Date().toISOString(), TIME_ZONE).date}
                  labelSuffix="publicación"
                />
                <p className="text-xs text-muted-foreground">
                  Es la que ven el lector y Google, y ordena el blog.
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Publicada, se ve en trasteros.pro/blog y en el mapa del sitio.
            </p>
          </fieldset>

          <div className="min-w-0 space-y-1">
            <Label className="text-muted-foreground">Vista previa</Label>
            <div className="max-h-[75vh] overflow-y-auto rounded-md border p-4">
              {contentMarkdown.trim() ? (
                <PlatformBlogContent
                  markdown={contentMarkdown}
                  showToc={form.showToc}
                  endCta={settings.data?.endCta ?? null}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  Escribe el texto para ver la vista previa.
                </p>
              )}
            </div>
          </div>
        </div>
        <DialogFooter className="gap-2 sm:justify-between">
          <div className="flex flex-wrap gap-2">
            {current && !current.isPublished && (
              <Button
                variant="outline"
                disabled={webPreview.pending}
                onClick={() => void webPreview.open(current.id)}
              >
                <Eye className="mr-2 size-4" />
                Vista previa en la web
              </Button>
            )}
            {current && (
              <Button variant="outline" onClick={() => setHistory(true)}>
                <History className="mr-2 size-4" />
                Historial
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void requestClose()}>
              Cerrar
            </Button>
            <Button
              onClick={() => void onSave()}
              disabled={
                !canEdit || save.isPending || uploading > 0 || categoriesTooMany || !scheduleOk
              }
            >
              {save.isPending && <Loader2 className="mr-2 size-4 animate-spin" />}
              Guardar
            </Button>
          </div>
        </DialogFooter>
        {history && current && (
          <PlatformBlogVersionsDialog
            post={current}
            canEdit={canEdit}
            dirty={dirty}
            onRestored={(restored) => {
              clearBlogDraft(draftKey);
              setCurrent(restored);
              const next = toForm(restored);
              setForm(next);
              setContentMarkdown(next.contentMarkdown);
            }}
            onClose={() => setHistory(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
