'use client';

import {
  SUCCESS_STORY_BLOCK_LABELS,
  SUCCESS_STORY_FEATURE_SLUGS,
  SUCCESS_STORY_MAX_HIGHLIGHTS,
  SUCCESS_STORY_MAX_IMAGES,
  SUCCESS_STORY_MAX_TIME_ROWS,
  SUCCESS_STORY_PLACEHOLDER,
  formatSuccessStoryMinutes,
  successStoryPath,
  successStoryPublishIssues,
  successStoryDataLabel,
  successStoryTimeSaved,
  type SuccessStoryBlockDto,
  type SuccessStoryDto,
  type SuccessStoryIssue,
  type SuccessStoryMetricInput,
  type UpdateSuccessStoryInput,
} from '@storageos/shared';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  CheckCircle2,
  ExternalLink,
  Eye,
  ImagePlus,
  Loader2,
  Plus,
  Save,
  Trash2,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';

import { useSuccessStoryPreview } from '../preview';

import { ComputedMetricsCard } from './computed-metrics-card';
import { SuccessStoryResultsCard } from './results-card';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  useAdminSuccessStory,
  useUpdateSuccessStory,
  useUploadSuccessStoryImage,
} from '@/lib/admin/success-stories-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import { FEATURE_PAGES } from '@/lib/marketing/pages';
import { useUnsavedChangesGuard } from '@/lib/unsaved-changes';

const SITE = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://trasteros.pro').replace(/\/$/, '');

const SELECT_CLASS =
  'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const FEATURE_TITLES = new Map(FEATURE_PAGES.map((p) => [p.slug, p.navTitle]));

const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp';

interface Draft {
  name: string;
  slug: string;
  location: string;
  unitsCount: string;
  summary: string;
  websiteUrl: string;
  logoKey: string | null;
  logoUrl: string | null;
  logoAlt: string;
  coverImageKey: string | null;
  coverImageUrl: string | null;
  coverImageAlt: string;
  ogImageKey: string | null;
  ogImageUrl: string | null;
  highlights: SuccessStoryMetricInput[];
  blocks: SuccessStoryBlockDto[];
  seoTitle: string;
  seoDescription: string;
  featuredOnHome: boolean;
}

function toDraft(s: SuccessStoryDto): Draft {
  return {
    name: s.name,
    slug: s.slug,
    location: s.location ?? '',
    unitsCount: s.unitsCount ? String(s.unitsCount) : '',
    summary: s.summary,
    websiteUrl: s.websiteUrl ?? '',
    logoKey: s.logoKey,
    logoUrl: s.logoUrl,
    logoAlt: s.logoAlt,
    coverImageKey: s.coverImageKey,
    coverImageUrl: s.coverImageUrl,
    coverImageAlt: s.coverImageAlt,
    ogImageKey: s.ogImageKey,
    ogImageUrl: s.ogImageUrl,
    highlights: s.highlights,
    blocks: s.blocks,
    seoTitle: s.seoTitle ?? '',
    seoDescription: s.seoDescription ?? '',
    featuredOnHome: s.featuredOnHome,
  };
}

function unitsOf(d: Draft): number | null {
  const n = Number.parseInt(d.unitsCount, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lo que se manda al guardar (las cifras vacías se quitan). */
function toPayload(d: Draft): UpdateSuccessStoryInput {
  return {
    name: d.name.trim(),
    slug: d.slug.trim(),
    location: d.location,
    unitsCount: unitsOf(d),
    summary: d.summary,
    websiteUrl: d.websiteUrl.trim(),
    logoKey: d.logoKey,
    logoAlt: d.logoAlt,
    coverImageKey: d.coverImageKey,
    coverImageAlt: d.coverImageAlt,
    ogImageKey: d.ogImageKey,
    highlights: d.highlights.filter((h) => h.value.trim() || h.label.trim()),
    blocks: d.blocks.map((b) => ({
      key: b.key,
      enabled: b.enabled,
      title: b.title,
      challenge: b.challenge,
      solution: b.solution,
      result: b.result,
      images: b.images.map(({ key, alt, caption }) => ({ key, alt, caption })),
      metric: b.metric && (b.metric.value.trim() || b.metric.label.trim()) ? b.metric : null,
      featureSlug: b.featureSlug,
      timeRows: b.timeRows,
    })),
    seoTitle: d.seoTitle,
    seoDescription: d.seoDescription,
    featuredOnHome: d.featuredOnHome,
  };
}

function issuesOf(d: Draft) {
  return successStoryPublishIssues({
    summary: d.summary,
    location: d.location,
    unitsCount: unitsOf(d),
    hasLogo: Boolean(d.logoKey),
    logoAlt: d.logoAlt,
    hasCover: Boolean(d.coverImageKey),
    coverImageAlt: d.coverImageAlt,
    seoDescription: d.seoDescription,
    highlights: d.highlights,
    blocks: d.blocks,
  });
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

/** Editor de un caso de éxito (panel admin → Casos de éxito). */
export default function AdminSuccessStoryEditorPage() {
  const { id } = useParams<{ id: string }>();
  const story = useAdminSuccessStory(id);
  if (story.isError) return <AdminError onRetry={() => void story.refetch()} />;
  if (!story.data) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  return <Editor key={story.data.id} story={story.data} />;
}

function Editor({ story: initial }: { story: SuccessStoryDto }) {
  const canEdit = useIsSuperadmin();
  // El caso tal como está guardado (las cifras calculadas cambian sin el borrador).
  const [story, setStory] = useState(initial);
  const confirm = useConfirm();
  const save = useUpdateSuccessStory(story.id);
  const upload = useUploadSuccessStoryImage(story.id);
  const preview = useSuccessStoryPreview();
  const [saved, setSaved] = useState<Draft>(() => toDraft(story));
  const [draft, setDraft] = useState<Draft>(saved);
  const [serverIssues, setServerIssues] = useState<SuccessStoryIssue[]>([]);
  const [uploading, setUploading] = useState(0);

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(saved), [draft, saved]);
  useUnsavedChangesGuard(dirty);
  const issues = useMemo(() => issuesOf(draft), [draft]);

  useEffect(() => setServerIssues([]), [draft]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const setBlock = (i: number, patch: Partial<SuccessStoryBlockDto>) =>
    setDraft((d) => ({
      ...d,
      blocks: d.blocks.map((b, j) => (j === i ? { ...b, ...patch } : b)),
    }));

  async function uploadFile(file: File, compress = true) {
    setUploading((n) => n + 1);
    try {
      return await upload.mutateAsync({ file, compress });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo subir la imagen.');
      return null;
    } finally {
      setUploading((n) => n - 1);
    }
  }

  async function submit(publish?: boolean) {
    try {
      const next = await save.mutateAsync({
        ...toPayload(draft),
        ...(publish !== undefined ? { isPublished: publish } : {}),
      });
      const d = toDraft(next);
      setStory(next);
      setSaved(d);
      setDraft(d);
      toast.success(
        publish === true
          ? 'Caso publicado.'
          : publish === false
            ? 'Caso despublicado: ya no se ve en la web.'
            : 'Cambios guardados.',
      );
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'story_not_ready') {
        const details = err.body.details as { issues?: SuccessStoryIssue[] } | undefined;
        setServerIssues(details?.issues ?? []);
      }
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  async function onUnpublish() {
    if (
      !(await confirm({
        title: '¿Despublicar el caso?',
        description: 'Deja de verse en la web. Puedes volver a publicarlo cuando quieras.',
        confirmLabel: 'Despublicar',
      }))
    )
      return;
    await submit(false);
  }

  const busy = save.isPending || uploading > 0;
  const disabled = !canEdit;
  const errors = serverIssues.length > 0 ? serverIssues : issues.errors;

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="space-y-3">
        <Link
          href="/admin/success-stories"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          Casos de éxito
        </Link>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold tracking-tight">{saved.name}</h1>
              {story.isPublished ? (
                <Badge>Publicado</Badge>
              ) : (
                <Badge variant="secondary">Borrador</Badge>
              )}
              {dirty && (
                <Badge
                  variant="outline"
                  className="border-amber-500 text-amber-700 dark:text-amber-300"
                >
                  Cambios sin guardar
                </Badge>
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {SITE.replace(/^https?:\/\//, '')}
              {successStoryPath(saved.slug)}
              {story.publishedAt && ` · publicado el ${formatDate(story.publishedAt)}`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={preview.pending || dirty}
              title={dirty ? 'Guarda los cambios para verlos en la vista previa' : undefined}
              onClick={() => void preview.open(story.id)}
            >
              <Eye className="mr-1 size-4" />
              Vista previa
            </Button>
            {story.isPublished && (
              <Button asChild size="sm" variant="ghost">
                <a
                  href={`${SITE}${successStoryPath(saved.slug)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink className="mr-1 size-4" />
                  Ver en la web
                </a>
              </Button>
            )}
            {canEdit && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !dirty}
                  onClick={() => void submit()}
                >
                  {save.isPending ? (
                    <Loader2 className="mr-1 size-4 animate-spin" />
                  ) : (
                    <Save className="mr-1 size-4" />
                  )}
                  Guardar
                </Button>
                {story.isPublished ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void onUnpublish()}
                  >
                    Despublicar
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={busy || issues.errors.length > 0}
                    title={
                      issues.errors.length > 0
                        ? 'Resuelve lo que falta antes de publicar'
                        : undefined
                    }
                    onClick={() => void submit(true)}
                  >
                    Publicar
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <Alert>
        <Camera className="size-4" />
        <AlertTitle>Antes de subir imágenes</AlertTitle>
        <AlertDescription>
          Las capturas del programa, siempre de la cuenta demo (datos inventados), nunca de
          inquilinos reales. Las fotos del centro, sin personas ni matrículas. Sin citas ni
          testimonios inventados, y las cifras, solo las que dé el cliente: deja{' '}
          <code className="rounded bg-muted px-1">{SUCCESS_STORY_PLACEHOLDER}</code> donde falte una
          (ese bloque no se publica hasta rellenarla).
        </AlertDescription>
      </Alert>

      <IssuesCard errors={errors} warnings={issues.warnings} published={story.isPublished} />

      <SuccessStoryResultsCard storyId={story.id} published={story.isPublished} />

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Datos del caso</CardTitle>
          <CardDescription>La cabecera de la página y la tarjeta del listado.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="Nombre del cliente" id="story-name">
            <Input
              id="story-name"
              maxLength={120}
              disabled={disabled}
              value={draft.name}
              onChange={(e) => set('name', e.target.value)}
            />
          </Field>
          <Field
            label="Dirección"
            id="story-slug"
            hint="Al cambiarla, la antigua lleva a la nueva."
          >
            <div className="flex items-center gap-1">
              <span className="shrink-0 text-sm text-muted-foreground">/casos-de-exito/</span>
              <Input
                id="story-slug"
                maxLength={100}
                disabled={disabled}
                value={draft.slug}
                onChange={(e) => set('slug', e.target.value.toLowerCase())}
              />
            </div>
          </Field>
          <Field label="Localidad" id="story-location">
            <Input
              id="story-location"
              maxLength={120}
              disabled={disabled}
              placeholder="Por rellenar"
              value={draft.location}
              onChange={(e) => set('location', e.target.value)}
            />
          </Field>
          <Field label="Número de trasteros" id="story-units">
            <Input
              id="story-units"
              type="number"
              inputMode="numeric"
              min={1}
              disabled={disabled}
              placeholder="Por rellenar"
              value={draft.unitsCount}
              onChange={(e) => set('unitsCount', e.target.value)}
            />
          </Field>
          <Field
            label="Resumen (1-2 frases)"
            id="story-summary"
            className="sm:col-span-2"
            counter={`${draft.summary.length}/400`}
          >
            <Textarea
              id="story-summary"
              rows={3}
              maxLength={400}
              disabled={disabled}
              value={draft.summary}
              onChange={(e) => set('summary', e.target.value)}
            />
          </Field>
          <Field
            label="Web del cliente"
            id="story-web"
            className="sm:col-span-2"
            hint="Enlace «Visitar su web» (con https://)."
          >
            <Input
              id="story-web"
              type="url"
              maxLength={300}
              disabled={disabled}
              placeholder="https://"
              value={draft.websiteUrl}
              onChange={(e) => set('websiteUrl', e.target.value)}
            />
          </Field>
          <div className="flex items-start gap-2 sm:col-span-2">
            <Checkbox
              id="story-featured"
              disabled={disabled}
              checked={draft.featuredOnHome}
              onCheckedChange={(v) => set('featuredOnHome', v === true)}
            />
            <div className="space-y-0.5">
              <Label htmlFor="story-featured">Destacar en la portada</Label>
              <p className="text-xs text-muted-foreground">
                Franja con este caso en la portada de trasteros.pro, solo mientras esté publicado.
                Uno a la vez: marcarlo quita el que hubiera.
              </p>
            </div>
          </div>
          <ImageField
            label="Logo del cliente"
            url={draft.logoUrl}
            alt={draft.logoAlt}
            disabled={disabled || busy}
            contain
            onUpload={async (file) => {
              const up = await uploadFile(file, false);
              if (up) setDraft((d) => ({ ...d, logoKey: up.key, logoUrl: up.url }));
            }}
            onRemove={() => setDraft((d) => ({ ...d, logoKey: null, logoUrl: null }))}
            onAlt={(v) => set('logoAlt', v)}
          />
          <ImageField
            label="Portada"
            url={draft.coverImageUrl}
            alt={draft.coverImageAlt}
            disabled={disabled || busy}
            onUpload={async (file) => {
              const up = await uploadFile(file);
              if (up) setDraft((d) => ({ ...d, coverImageKey: up.key, coverImageUrl: up.url }));
            }}
            onRemove={() => setDraft((d) => ({ ...d, coverImageKey: null, coverImageUrl: null }))}
            onAlt={(v) => set('coverImageAlt', v)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Cifras destacadas</CardTitle>
          <CardDescription>
            Hasta {SUCCESS_STORY_MAX_HIGHLIGHTS}, en la cabecera del caso (y 3 en la tarjeta del
            listado). Solo las que dé el cliente.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {draft.highlights.map((h, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[140px_1fr_auto]">
              <Input
                aria-label={`Valor de la cifra ${i + 1}`}
                maxLength={24}
                disabled={disabled}
                placeholder="87 %"
                value={h.value}
                onChange={(e) =>
                  set(
                    'highlights',
                    // Cambiada a mano: deja de ser una cifra calculada.
                    draft.highlights.map((x, j) =>
                      j === i ? { value: e.target.value, label: x.label } : x,
                    ),
                  )
                }
              />
              <Input
                aria-label={`Qué mide la cifra ${i + 1}`}
                maxLength={100}
                disabled={disabled}
                placeholder="de las altas, por la reserva online"
                value={h.label}
                onChange={(e) =>
                  set(
                    'highlights',
                    draft.highlights.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)),
                  )
                }
              />
              <div className="flex items-center gap-1">
                {h.source && <ComputedBadge />}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Quitar la cifra ${i + 1}`}
                  disabled={disabled}
                  onClick={() =>
                    set(
                      'highlights',
                      draft.highlights.filter((_, j) => j !== i),
                    )
                  }
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </div>
          ))}
          {draft.highlights.some((h) => h.source) && (
            <p className="text-xs text-muted-foreground">
              Las marcadas como «Calculada» salen de los datos del centro
              {story.metricsAsOf ? ` (${successStoryDataLabel(story.metricsAsOf)})` : ''}: si
              cambias su valor a mano, deja de serlo.
            </p>
          )}
          {draft.highlights.length < SUCCESS_STORY_MAX_HIGHLIGHTS && (
            <Button
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => set('highlights', [...draft.highlights, { value: '', label: '' }])}
            >
              <Plus className="mr-1 size-4" />
              Añadir cifra
            </Button>
          )}
        </CardContent>
      </Card>

      <ComputedMetricsCard
        story={story}
        canEdit={canEdit}
        dirty={dirty}
        onStory={(next) => {
          const d = toDraft(next);
          setStory(next);
          setSaved(d);
          setDraft(d);
        }}
      />

      <div className="space-y-3">
        <div>
          <h2 className="text-lg font-semibold">Bloques</h2>
          <p className="text-sm text-muted-foreground">
            Solo se ven los activos, en este orden. Cada uno: el reto, cómo lo resuelve TrasterOS y
            el resultado (admiten negrita, listas y enlaces con Markdown).
          </p>
        </div>
        {draft.blocks.map((b, i) => (
          <BlockEditor
            key={b.key}
            block={b}
            index={i}
            count={draft.blocks.length}
            disabled={disabled}
            busy={busy}
            errors={errors.filter((e) => e.blockKey === b.key)}
            onChange={(patch) => setBlock(i, patch)}
            onMove={(to) => set('blocks', move(draft.blocks, i, to))}
            onUpload={async (file) => {
              const up = await uploadFile(file);
              if (!up) return;
              setDraft((d) => ({
                ...d,
                blocks: d.blocks.map((x, j) =>
                  j === i
                    ? {
                        ...x,
                        images: [...x.images, { key: up.key, url: up.url, alt: '', caption: '' }],
                      }
                    : x,
                ),
              }));
            }}
          />
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Google y redes</CardTitle>
          <CardDescription>
            Sin título, «{saved.name}: caso de éxito con TrasterOS»; sin descripción, el resumen.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <Field
            label="Título para Google"
            id="story-seo-title"
            counter={`${draft.seoTitle.length}/70`}
          >
            <Input
              id="story-seo-title"
              maxLength={70}
              disabled={disabled}
              value={draft.seoTitle}
              onChange={(e) => set('seoTitle', e.target.value)}
            />
          </Field>
          <Field
            label="Descripción para Google"
            id="story-seo-description"
            counter={`${draft.seoDescription.length}/160`}
          >
            <Textarea
              id="story-seo-description"
              rows={2}
              maxLength={160}
              disabled={disabled}
              value={draft.seoDescription}
              onChange={(e) => set('seoDescription', e.target.value)}
            />
          </Field>
          <ImageField
            label="Imagen para redes (opcional; si no, la portada)"
            url={draft.ogImageUrl}
            disabled={disabled || busy}
            onUpload={async (file) => {
              const up = await uploadFile(file);
              if (up) setDraft((d) => ({ ...d, ogImageKey: up.key, ogImageUrl: up.url }));
            }}
            onRemove={() => setDraft((d) => ({ ...d, ogImageKey: null, ogImageUrl: null }))}
          />
        </CardContent>
      </Card>

      {canEdit && dirty && (
        <div className="sticky bottom-4 flex justify-end">
          <Button disabled={busy} onClick={() => void submit()} className="shadow-lg">
            {save.isPending ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : (
              <Save className="mr-2 size-4" />
            )}
            Guardar los cambios
          </Button>
        </div>
      )}
    </div>
  );
}

function IssuesCard({
  errors,
  warnings,
  published,
}: {
  errors: SuccessStoryIssue[];
  warnings: SuccessStoryIssue[];
  published: boolean;
}) {
  if (errors.length === 0 && warnings.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
        <CheckCircle2 className="size-4" />
        Listo para publicar: no falta nada.
      </p>
    );
  }
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">
          {published ? 'Comprobaciones del caso publicado' : 'Antes de publicar'}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {errors.map((e, i) => (
          <p key={`e${i}`} className="flex items-start gap-2 text-destructive">
            <XCircle className="mt-0.5 size-4 shrink-0" />
            {e.message}
          </p>
        ))}
        {warnings.map((w, i) => (
          <p key={`w${i}`} className="flex items-start gap-2 text-amber-700 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            {w.message}
          </p>
        ))}
        {errors.length > 0 && (
          <p className="pt-1 text-xs text-muted-foreground">
            Lo rojo impide publicar (y guardar si ya está publicado); lo ámbar es un aviso.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function Field({
  label,
  id,
  hint,
  counter,
  className = '',
  children,
}: {
  label: string;
  id: string;
  hint?: string;
  counter?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={id}>{label}</Label>
        {counter && <span className="text-xs text-muted-foreground">{counter}</span>}
      </div>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function ImageField({
  label,
  url,
  alt,
  disabled,
  contain = false,
  onUpload,
  onRemove,
  onAlt,
}: {
  label: string;
  url: string | null;
  /** Sin `onAlt`, la imagen no lleva texto alternativo propio (la de redes). */
  alt?: string;
  disabled: boolean;
  contain?: boolean;
  onUpload: (file: File) => Promise<void>;
  onRemove: () => void;
  onAlt?: (value: string) => void;
}) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex items-start gap-3">
        <div className="flex size-24 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted">
          {url ? (
            // eslint-disable-next-line @next/next/no-img-element -- miniatura del panel
            <img
              src={url}
              alt={alt ?? ''}
              className={`size-full ${contain ? 'object-contain p-1' : 'object-cover'}`}
            />
          ) : (
            <ImagePlus className="size-6 text-muted-foreground" />
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm" variant="outline" disabled={disabled}>
              <label className={disabled ? 'pointer-events-none opacity-50' : 'cursor-pointer'}>
                {url ? 'Cambiar' : 'Subir'}
                <input
                  type="file"
                  accept={IMAGE_ACCEPT}
                  className="sr-only"
                  disabled={disabled}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void onUpload(file);
                  }}
                />
              </label>
            </Button>
            {url && (
              <Button size="sm" variant="ghost" disabled={disabled} onClick={onRemove}>
                Quitar
              </Button>
            )}
          </div>
          {onAlt && url && (
            <Input
              aria-label={`Texto alternativo: ${label}`}
              maxLength={200}
              disabled={disabled}
              placeholder="Texto alternativo (qué se ve)"
              value={alt ?? ''}
              onChange={(e) => onAlt(e.target.value)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function BlockEditor({
  block,
  index,
  count,
  disabled,
  busy,
  errors,
  onChange,
  onMove,
  onUpload,
}: {
  block: SuccessStoryBlockDto;
  index: number;
  count: number;
  disabled: boolean;
  busy: boolean;
  errors: SuccessStoryIssue[];
  onChange: (patch: Partial<SuccessStoryBlockDto>) => void;
  onMove: (to: number) => void;
  onUpload: (file: File) => Promise<void>;
}) {
  const id = (f: string) => `block-${block.key}-${f}`;
  const time = block.key === 'tiempo' ? successStoryTimeSaved(block.timeRows) : null;
  return (
    <Card className={block.enabled ? '' : 'opacity-80'}>
      <details open={block.enabled || errors.length > 0}>
        <summary className="flex cursor-pointer list-none items-center gap-3 p-4 [&::-webkit-details-marker]:hidden">
          <span className="w-6 text-center text-sm font-semibold text-muted-foreground">
            {index + 1}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">
              {block.title || SUCCESS_STORY_BLOCK_LABELS[block.key]}
            </p>
            <p className="text-xs text-muted-foreground">{SUCCESS_STORY_BLOCK_LABELS[block.key]}</p>
          </div>
          {errors.length > 0 && block.enabled && (
            <Badge variant="outline" className="border-destructive text-destructive">
              Por resolver
            </Badge>
          )}
          <Badge variant={block.enabled ? 'default' : 'secondary'}>
            {block.enabled ? 'Activo' : 'Apagado'}
          </Badge>
        </summary>
        <CardContent className="space-y-4 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox
                checked={block.enabled}
                disabled={disabled}
                onCheckedChange={(v) => onChange({ enabled: v === true })}
              />
              Mostrar este bloque en el caso
            </label>
            <div className="flex gap-1">
              <Button
                size="sm"
                variant="outline"
                aria-label="Subir el bloque"
                disabled={disabled || index === 0}
                onClick={() => onMove(index - 1)}
              >
                <ArrowUp className="size-4" />
              </Button>
              <Button
                size="sm"
                variant="outline"
                aria-label="Bajar el bloque"
                disabled={disabled || index === count - 1}
                onClick={() => onMove(index + 1)}
              >
                <ArrowDown className="size-4" />
              </Button>
            </div>
          </div>
          {errors.map((e, i) => (
            <p key={i} className="flex items-start gap-2 text-sm text-destructive">
              <XCircle className="mt-0.5 size-4 shrink-0" />
              {e.message}
            </p>
          ))}
          <Field label="Título" id={id('title')}>
            <Input
              id={id('title')}
              maxLength={120}
              disabled={disabled}
              value={block.title}
              onChange={(e) => onChange({ title: e.target.value })}
            />
          </Field>
          <div className="grid gap-4 lg:grid-cols-3">
            <Field label="El reto" id={id('challenge')} counter={`${block.challenge.length}/2000`}>
              <Textarea
                id={id('challenge')}
                rows={6}
                maxLength={2000}
                disabled={disabled}
                value={block.challenge}
                onChange={(e) => onChange({ challenge: e.target.value })}
              />
            </Field>
            <Field
              label="Cómo lo resuelve TrasterOS"
              id={id('solution')}
              counter={`${block.solution.length}/3000`}
            >
              <Textarea
                id={id('solution')}
                rows={6}
                maxLength={3000}
                disabled={disabled}
                value={block.solution}
                onChange={(e) => onChange({ solution: e.target.value })}
              />
            </Field>
            <Field label="Resultado" id={id('result')} counter={`${block.result.length}/2000`}>
              <Textarea
                id={id('result')}
                rows={6}
                maxLength={2000}
                disabled={disabled}
                value={block.result}
                onChange={(e) => onChange({ result: e.target.value })}
              />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-[140px_1fr_1fr]">
            <Field
              label="Cifra (opcional)"
              id={id('metric-value')}
              {...(block.metric?.source ? { hint: 'Calculada con los datos del centro.' } : {})}
            >
              <Input
                id={id('metric-value')}
                maxLength={24}
                disabled={disabled}
                placeholder="87 %"
                value={block.metric?.value ?? ''}
                onChange={(e) =>
                  // Cambiada a mano: deja de ser una cifra calculada.
                  onChange({ metric: { value: e.target.value, label: block.metric?.label ?? '' } })
                }
              />
            </Field>
            <Field label="Qué mide" id={id('metric-label')}>
              <Input
                id={id('metric-label')}
                maxLength={100}
                disabled={disabled}
                value={block.metric?.label ?? ''}
                onChange={(e) =>
                  onChange({
                    metric: {
                      ...(block.metric?.source ? { source: block.metric.source } : {}),
                      value: block.metric?.value ?? '',
                      label: e.target.value,
                    },
                  })
                }
              />
            </Field>
            <Field label="Enlace a la funcionalidad" id={id('feature')}>
              <select
                id={id('feature')}
                className={SELECT_CLASS}
                disabled={disabled}
                value={block.featureSlug ?? ''}
                onChange={(e) =>
                  onChange({
                    featureSlug: (e.target.value || null) as SuccessStoryBlockDto['featureSlug'],
                  })
                }
              >
                <option value="">Sin enlace</option>
                {SUCCESS_STORY_FEATURE_SLUGS.map((s) => (
                  <option key={s} value={s}>
                    {FEATURE_TITLES.get(s) ?? s}
                  </option>
                ))}
              </select>
            </Field>
          </div>

          {block.key === 'tiempo' && time && (
            <div className="space-y-2">
              <Label>Antes / con TrasterOS (minutos al mes, estimación del cliente)</Label>
              {block.timeRows.map((r, i) => (
                <div key={i} className="grid gap-2 sm:grid-cols-[1fr_120px_120px_auto]">
                  <Input
                    aria-label={`Tarea ${i + 1}`}
                    maxLength={120}
                    disabled={disabled}
                    placeholder="Emitir las facturas del mes"
                    value={r.task}
                    onChange={(e) =>
                      onChange({
                        timeRows: block.timeRows.map((x, j) =>
                          j === i ? { ...x, task: e.target.value } : x,
                        ),
                      })
                    }
                  />
                  <Input
                    aria-label={`Minutos antes, tarea ${i + 1}`}
                    type="number"
                    min={0}
                    disabled={disabled}
                    value={r.beforeMinutes}
                    onChange={(e) =>
                      onChange({
                        timeRows: block.timeRows.map((x, j) =>
                          j === i
                            ? { ...x, beforeMinutes: Math.max(0, Number(e.target.value) || 0) }
                            : x,
                        ),
                      })
                    }
                  />
                  <Input
                    aria-label={`Minutos ahora, tarea ${i + 1}`}
                    type="number"
                    min={0}
                    disabled={disabled}
                    value={r.nowMinutes}
                    onChange={(e) =>
                      onChange({
                        timeRows: block.timeRows.map((x, j) =>
                          j === i
                            ? { ...x, nowMinutes: Math.max(0, Number(e.target.value) || 0) }
                            : x,
                        ),
                      })
                    }
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Quitar la tarea ${i + 1}`}
                    disabled={disabled}
                    onClick={() => onChange({ timeRows: block.timeRows.filter((_, j) => j !== i) })}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {block.timeRows.length < SUCCESS_STORY_MAX_TIME_ROWS && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={disabled}
                    onClick={() =>
                      onChange({
                        timeRows: [
                          ...block.timeRows,
                          { task: '', beforeMinutes: 0, nowMinutes: 0 },
                        ],
                      })
                    }
                  >
                    <Plus className="mr-1 size-4" />
                    Añadir tarea
                  </Button>
                )}
                {block.timeRows.length > 0 && (
                  <p className="text-sm">
                    Antes {formatSuccessStoryMinutes(time.beforeMinutes)} · ahora{' '}
                    {formatSuccessStoryMinutes(time.nowMinutes)} ·{' '}
                    <strong>{time.savedHours.toLocaleString('es-ES')} h ahorradas al mes</strong>
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label>
              Imágenes ({block.images.length}/{SUCCESS_STORY_MAX_IMAGES})
            </Label>
            {block.images.map((img, i) => (
              <div key={img.key} className="flex flex-col gap-2 rounded-lg border p-2 sm:flex-row">
                {/* eslint-disable-next-line @next/next/no-img-element -- miniatura del panel */}
                <img
                  src={img.url}
                  alt={img.alt}
                  className="h-20 w-32 shrink-0 rounded object-cover"
                />
                <div className="grid min-w-0 flex-1 gap-2">
                  <Input
                    aria-label={`Texto alternativo de la imagen ${i + 1}`}
                    maxLength={200}
                    disabled={disabled}
                    placeholder="Texto alternativo (obligatorio para publicar)"
                    className={img.alt.trim() ? '' : 'border-destructive'}
                    value={img.alt}
                    onChange={(e) =>
                      onChange({
                        images: block.images.map((x, j) =>
                          j === i ? { ...x, alt: e.target.value } : x,
                        ),
                      })
                    }
                  />
                  <Input
                    aria-label={`Pie de la imagen ${i + 1}`}
                    maxLength={200}
                    disabled={disabled}
                    placeholder="Pie (opcional)"
                    value={img.caption}
                    onChange={(e) =>
                      onChange({
                        images: block.images.map((x, j) =>
                          j === i ? { ...x, caption: e.target.value } : x,
                        ),
                      })
                    }
                  />
                </div>
                <div className="flex gap-1 sm:flex-col">
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Mover antes"
                    disabled={disabled || i === 0}
                    onClick={() => onChange({ images: move(block.images, i, i - 1) })}
                  >
                    <ArrowUp className="size-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Mover después"
                    disabled={disabled || i === block.images.length - 1}
                    onClick={() => onChange({ images: move(block.images, i, i + 1) })}
                  >
                    <ArrowDown className="size-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Quitar la imagen ${i + 1}`}
                    disabled={disabled}
                    onClick={() => onChange({ images: block.images.filter((_, j) => j !== i) })}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
            {block.images.length < SUCCESS_STORY_MAX_IMAGES && (
              <Button asChild size="sm" variant="outline" disabled={disabled || busy}>
                <label
                  className={disabled || busy ? 'pointer-events-none opacity-50' : 'cursor-pointer'}
                >
                  <ImagePlus className="mr-1 size-4" />
                  Añadir foto o captura
                  <input
                    type="file"
                    accept={IMAGE_ACCEPT}
                    className="sr-only"
                    disabled={disabled || busy}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (file) void onUpload(file);
                    }}
                  />
                </label>
              </Button>
            )}
          </div>
        </CardContent>
      </details>
    </Card>
  );
}

/** Cifra que sale de los datos del centro (fijada; «Recalcular» la actualiza). */
function ComputedBadge() {
  return (
    <Badge variant="secondary" className="whitespace-nowrap">
      Calculada
    </Badge>
  );
}
