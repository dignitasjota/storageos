'use client';

import {
  FEATURE_LABELS,
  HELP_IMAGE_MAX_BYTES,
  HELP_IMAGE_MIME_TYPES,
  HELP_TOPIC_GROUPS,
  HELP_TOPIC_ID_RE,
  HelpTopicContentSchema,
  offerableFeatures,
  helpStepParts,
  searchHelpTopics,
  toEmbedVideoUrl,
  type AdminHelpTopicDto,
  type HelpTopic,
  type HelpTopicContentInput,
  type HelpTopicGroup,
  type TenantFeature,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { HelpMissesCard } from './help-misses-card';

import { AdminError } from '@/components/admin/admin-error';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  useAdminHelpTopics,
  useCreateHelpTopic,
  useResetHelpTopic,
  useUpdateHelpTopic,
  useUploadHelpImage,
} from '@/lib/admin/help-topics-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const NO_FEATURE = '__none__';

interface FormState {
  id: string;
  group: HelpTopicGroup;
  title: string;
  summary: string;
  steps: string[];
  links: { label: string; href: string }[];
  keywords: string;
  feature: TenantFeature | null;
  position: string;
  published: boolean;
  imageKey: string | null;
  imageUrl: string | null;
  videoUrl: string;
}

function formFrom(topic: AdminHelpTopicDto | null, nextPosition: number): FormState {
  if (!topic) {
    return {
      id: '',
      group: 'Día a día',
      title: '',
      summary: '',
      steps: [''],
      links: [],
      keywords: '',
      feature: null,
      position: String(nextPosition),
      published: true,
      imageKey: null,
      imageUrl: null,
      videoUrl: '',
    };
  }
  return {
    id: topic.id,
    group: topic.group,
    title: topic.title,
    summary: topic.summary,
    steps: topic.steps.length > 0 ? [...topic.steps] : [''],
    links: topic.links.map((l) => ({ ...l })),
    keywords: topic.keywords ?? '',
    feature: topic.feature ?? null,
    position: String(topic.position),
    published: topic.published,
    imageKey: topic.imageKey,
    imageUrl: topic.imageUrl,
    videoUrl: topic.videoUrl ?? '',
  };
}

function contentOf(form: FormState): HelpTopicContentInput {
  return {
    group: form.group,
    title: form.title.trim(),
    summary: form.summary.trim(),
    steps: form.steps.map((s) => s.trim()).filter(Boolean),
    links: form.links
      .map((l) => ({ label: l.label.trim(), href: l.href.trim() }))
      .filter((l) => l.label || l.href),
    keywords: form.keywords.trim() || null,
    feature: form.feature,
  };
}

/** El texto del formulario es el mismo que el de la guía del código. */
function sameAsOriginal(content: HelpTopicContentInput, original: HelpTopic): boolean {
  return (
    content.group === original.group &&
    content.title === original.title &&
    content.summary === original.summary &&
    JSON.stringify(content.steps) === JSON.stringify(original.steps) &&
    JSON.stringify(content.links) === JSON.stringify(original.links) &&
    (content.keywords ?? '') === (original.keywords ?? '') &&
    (content.feature ?? null) === (original.feature ?? null)
  );
}

/** Mueve un elemento de una lista una posición arriba (-1) o abajo (+1). */
function move<T>(list: T[], index: number, dir: -1 | 1): T[] {
  const target = index + dir;
  if (target < 0 || target >= list.length) return list;
  const next = [...list];
  [next[index], next[target]] = [next[target] as T, next[index] as T];
  return next;
}

/** Etiqueta del orden de una guía en la lista. */
function orderLabel(position: number): string {
  return `Orden ${position}`;
}

/** Texto de un paso con su formato (`**negrita**`, `[texto](/pantalla)`), para la vista previa. */
function StepPreview({ step }: { step: string }) {
  return (
    <>
      {helpStepParts(step).map((p, i) =>
        p.kind === 'bold' ? (
          <strong key={i}>{p.text}</strong>
        ) : p.kind === 'link' ? (
          <span key={i} className="text-primary underline">
            {p.text}
          </span>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/** Posiciones estrictamente crecientes (si hay empates, las separa de una en una). */
function distinctPositions(list: AdminHelpTopicDto[]): number[] {
  const out: number[] = [];
  for (const t of list) out.push(Math.max(t.position, (out[out.length - 1] ?? -1) + 1));
  return out;
}

export default function AdminHelpTopicsPage() {
  const topics = useAdminHelpTopics();
  const canEdit = useIsSuperadmin();
  const update = useUpdateHelpTopic();
  const reset = useResetHelpTopic();
  const ask = useConfirm();
  const [editing, setEditing] = useState<AdminHelpTopicDto | 'new' | null>(null);
  const [search, setSearch] = useState('');

  const all = useMemo(() => topics.data ?? [], [topics.data]);
  const shown = useMemo(() => searchHelpTopics(all, search), [all, search]);
  const nextPosition = useMemo(() => Math.max(0, ...all.map((t) => t.position)) + 10, [all]);

  async function toggleHidden(topic: AdminHelpTopicDto) {
    try {
      await update.mutateAsync({ id: topic.id, input: { hidden: !topic.hidden } });
      toast.success(topic.hidden ? 'La guía vuelve a verse.' : 'Guía oculta para los tenants.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  /** Sube o baja una guía un puesto dentro de su grupo (cambia el orden de la vecina). */
  async function moveTopic(topic: AdminHelpTopicDto, dir: -1 | 1) {
    const group = all.filter((t) => t.group === topic.group);
    const index = group.findIndex((t) => t.id === topic.id);
    const target = index + dir;
    if (index === -1 || target < 0 || target >= group.length) return;
    const positions = distinctPositions(group);
    const order = [...group];
    [order[index], order[target]] = [
      order[target] as AdminHelpTopicDto,
      order[index] as AdminHelpTopicDto,
    ];
    try {
      for (const [i, t] of order.entries()) {
        const position = positions[i] as number;
        if (position !== t.position) {
          await update.mutateAsync({ id: t.id, input: { position } });
        }
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cambiar el orden.');
    }
  }

  async function onReset(topic: AdminHelpTopicDto) {
    const custom = topic.source === 'custom';
    const ok = await ask({
      title: custom ? '¿Borrar esta guía?' : '¿Dejar la guía como viene en la aplicación?',
      description: custom
        ? 'Los tenants dejarán de verla. Los enlaces que apunten a ella llevarán a «Cómo funciona».'
        : 'Se quitan tus cambios, la imagen y el vídeo, y vuelve a verse si estaba oculta.',
      confirmLabel: custom ? 'Borrar' : 'Restaurar',
      destructive: custom,
    });
    if (!ok) return;
    try {
      await reset.mutateAsync(topic.id);
      toast.success(custom ? 'Guía borrada.' : 'Guía restaurada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo hacer.');
    }
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Guías de ayuda</h1>
          <p className="max-w-3xl text-sm text-muted-foreground">
            Las guías de «Cómo funciona» del panel de los tenants. Las que vienen con la aplicación
            se pueden cambiar, ocultar o completar con una imagen o un vídeo; también puedes crear
            guías nuevas.
          </p>
        </div>
        {canEdit && (
          <Button size="sm" onClick={() => setEditing('new')}>
            <Plus className="mr-1 size-4" aria-hidden />
            Nueva guía
          </Button>
        )}
      </div>

      <HelpMissesCard />

      <div className="relative max-w-md">
        <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          aria-label="Buscar guías"
          placeholder="Buscar guías…"
          className="pl-9 text-base sm:text-sm"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {topics.isError ? (
        <AdminError onRetry={() => void topics.refetch()} />
      ) : topics.isLoading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : shown.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            {all.length === 0 ? 'Todavía no hay guías.' : 'Ninguna guía coincide con la búsqueda.'}
          </CardContent>
        </Card>
      ) : (
        HELP_TOPIC_GROUPS.filter((g) => shown.some((t) => t.group === g)).map((group) => (
          <section key={group} className="space-y-2">
            <h2 className="text-lg font-semibold">{group}</h2>
            <Card>
              <CardContent className="divide-y p-0">
                {shown
                  .filter((t) => t.group === group)
                  .map((topic) => (
                    <TopicRow
                      key={topic.id}
                      topic={topic}
                      canEdit={canEdit}
                      busy={update.isPending || reset.isPending}
                      canReorder={canEdit && search.trim() === ''}
                      isFirst={all.find((t) => t.group === group)?.id === topic.id}
                      isLast={[...all].reverse().find((t) => t.group === group)?.id === topic.id}
                      onEdit={() => setEditing(topic)}
                      onToggleHidden={() => void toggleHidden(topic)}
                      onReset={() => void onReset(topic)}
                      onMove={(dir) => void moveTopic(topic, dir)}
                    />
                  ))}
              </CardContent>
            </Card>
          </section>
        ))
      )}

      {editing && (
        <TopicDialog
          initial={editing === 'new' ? null : editing}
          nextPosition={nextPosition}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function TopicRow({
  topic,
  canEdit,
  busy,
  canReorder,
  isFirst,
  isLast,
  onEdit,
  onToggleHidden,
  onReset,
  onMove,
}: {
  topic: AdminHelpTopicDto;
  canEdit: boolean;
  busy: boolean;
  canReorder: boolean;
  isFirst: boolean;
  isLast: boolean;
  onEdit: () => void;
  onToggleHidden: () => void;
  onReset: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const custom = topic.source === 'custom';
  const changed =
    topic.edited || !!topic.imageKey || !!topic.videoUrl || topic.hidden || topic.positionChanged;
  return (
    <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{topic.title}</span>
          <code className="text-xs text-muted-foreground">#{topic.id}</code>
          <span className="text-xs text-muted-foreground">{orderLabel(topic.position)}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge variant="outline" className="text-[10px] font-normal">
            {custom ? 'Creada en el panel' : 'De la aplicación'}
          </Badge>
          {topic.edited && <Badge className="text-[10px] font-normal">Texto cambiado</Badge>}
          {topic.originalChanged && (
            <Badge
              variant="outline"
              className="border-amber-400 text-[10px] font-normal text-amber-700 dark:text-amber-300"
            >
              La aplicación ha corregido el original
            </Badge>
          )}
          {topic.hidden && (
            <Badge variant="secondary" className="text-[10px] font-normal">
              Oculta
            </Badge>
          )}
          {!topic.published && (
            <Badge variant="secondary" className="text-[10px] font-normal">
              Borrador
            </Badge>
          )}
          {topic.imageUrl && (
            <Badge variant="outline" className="text-[10px] font-normal">
              Imagen
            </Badge>
          )}
          {topic.videoEmbedUrl && (
            <Badge variant="outline" className="text-[10px] font-normal">
              Vídeo
            </Badge>
          )}
          {topic.feature && (
            <Badge variant="outline" className="text-[10px] font-normal">
              {FEATURE_LABELS[topic.feature]}
            </Badge>
          )}
        </div>
        {topic.updatedAt && (changed || custom) && (
          <p className="text-xs text-muted-foreground">
            Cambiada el {formatDateTime(topic.updatedAt)}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {canReorder && (
          <>
            <Button
              variant="ghost"
              size="icon"
              disabled={busy || isFirst}
              aria-label="Subir la guía"
              title="Subir"
              onClick={() => onMove(-1)}
            >
              <ArrowUp className="size-4" aria-hidden />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              disabled={busy || isLast}
              aria-label="Bajar la guía"
              title="Bajar"
              onClick={() => onMove(1)}
            >
              <ArrowDown className="size-4" aria-hidden />
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label={canEdit ? 'Editar' : 'Ver'}
          title={canEdit ? 'Editar' : 'Ver'}
          onClick={onEdit}
        >
          <Pencil className="size-4" aria-hidden />
        </Button>
        {canEdit && !custom && (
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={topic.hidden ? 'Volver a mostrar' : 'Ocultar'}
            title={topic.hidden ? 'Volver a mostrar' : 'Ocultar'}
            onClick={onToggleHidden}
          >
            {topic.hidden ? (
              <Eye className="size-4" aria-hidden />
            ) : (
              <EyeOff className="size-4" aria-hidden />
            )}
          </Button>
        )}
        {canEdit && (custom || changed) && (
          <Button
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label={custom ? 'Borrar' : 'Restaurar la original'}
            title={custom ? 'Borrar' : 'Restaurar la original'}
            onClick={onReset}
          >
            {custom ? (
              <Trash2 className="size-4 text-destructive" aria-hidden />
            ) : (
              <RotateCcw className="size-4" aria-hidden />
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

function TopicDialog({
  initial,
  nextPosition,
  onClose,
}: {
  initial: AdminHelpTopicDto | null;
  nextPosition: number;
  onClose: () => void;
}) {
  const canEdit = useIsSuperadmin();
  const qc = useQueryClient();
  const create = useCreateHelpTopic();
  const update = useUpdateHelpTopic();
  const upload = useUploadHelpImage();
  const ask = useConfirm();
  const [form, setForm] = useState<FormState>(() => formFrom(initial, nextPosition));
  const [baseline] = useState<FormState>(() => formFrom(initial, nextPosition));
  const [showPreview, setShowPreview] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(baseline);
  const isNew = !initial;
  const custom = !initial || initial.source === 'custom';
  const saving = create.isPending || update.isPending;
  const videoValid = !form.videoUrl.trim() || toEmbedVideoUrl(form.videoUrl) !== null;

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function onImage(file: File | undefined) {
    if (!file) return;
    if (!(HELP_IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
      toast.error('Solo imágenes PNG, JPG o WebP.');
      return;
    }
    if (file.size > HELP_IMAGE_MAX_BYTES) {
      toast.error('La imagen no puede pasar de 2 MB.');
      return;
    }
    try {
      const key = await upload.mutateAsync(file);
      setForm((f) => ({ ...f, imageKey: key, imageUrl: URL.createObjectURL(file) }));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo subir la imagen.');
    }
  }

  /** Cierra el diálogo; con cambios sin guardar pide confirmación (Escape o un clic fuera no los pierden en silencio). */
  async function requestClose() {
    if (dirty && canEdit) {
      const ok = await ask({
        title: '¿Descartar los cambios?',
        description: 'Lo que has escrito en esta guía se perderá.',
        confirmLabel: 'Descartar',
        destructive: true,
      });
      if (!ok) return;
    }
    onClose();
  }

  async function onSave() {
    const content = contentOf(form);
    const parsed = HelpTopicContentSchema.safeParse(content);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? 'Revisa los datos.');
      return;
    }
    if (!videoValid) {
      toast.error('El vídeo tiene que ser de YouTube o de Vimeo.');
      return;
    }
    const position = form.position.trim() === '' ? null : Number(form.position);
    if (position !== null && (!Number.isInteger(position) || position < 0)) {
      toast.error('El orden tiene que ser un número entero.');
      return;
    }
    try {
      if (isNew) {
        const id = form.id.trim();
        if (!HELP_TOPIC_ID_RE.test(id)) {
          toast.error('El identificador solo admite minúsculas, números y guiones.');
          return;
        }
        await create.mutateAsync({
          id,
          content: parsed.data,
          imageKey: form.imageKey,
          videoUrl: form.videoUrl.trim() || null,
          position,
          published: form.published,
        });
        toast.success('Guía creada.');
      } else {
        if (!dirty) {
          toast.info('No hay cambios que guardar.');
          onClose();
          return;
        }
        // Solo se manda lo que ha cambiado: guardar sin tocar nada no deja huella.
        const base = formFrom(initial, nextPosition);
        const contentChanged = JSON.stringify(contentOf(form)) !== JSON.stringify(contentOf(base));
        const keepOriginal = initial.original && sameAsOriginal(parsed.data, initial.original);
        const videoUrl = form.videoUrl.trim() || null;
        await update.mutateAsync({
          id: initial.id,
          input: {
            expectedUpdatedAt: initial.updatedAt,
            ...(contentChanged ? { content: keepOriginal ? null : parsed.data } : {}),
            ...(form.imageKey !== base.imageKey ? { imageKey: form.imageKey } : {}),
            ...(videoUrl !== (base.videoUrl.trim() || null) ? { videoUrl } : {}),
            ...(position !== (base.position.trim() === '' ? null : Number(base.position))
              ? { position }
              : {}),
            ...(custom && form.published !== base.published ? { published: form.published } : {}),
          },
        });
        toast.success('Guía guardada.');
      }
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.body.code === 'help_topic_changed') {
        // Otra persona la cambió mientras tanto: se recarga la lista y se cierra.
        toast.error(err.body.message);
        void qc.invalidateQueries({ queryKey: ['admin', 'help-topics'] });
        onClose();
        return;
      }
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  const disabled = !canEdit;

  return (
    <Dialog open onOpenChange={(open) => !open && void requestClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {isNew ? 'Nueva guía' : canEdit ? 'Editar guía' : 'Guía (solo lectura)'}
          </DialogTitle>
          <DialogDescription>
            Los tenants verán esta guía en «Cómo funciona» de su panel.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={disabled} className="space-y-4">
          {!custom && (
            <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              Esta guía viene con la aplicación. Si cambias el texto, los tenants verán el tuyo;
              «Restaurar la original» lo deshace.
            </p>
          )}
          {initial?.originalChanged && initial.original && (
            <div className="space-y-2 rounded-md border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <p>
                La aplicación ha corregido el texto de esta guía desde que lo cambiaste. Los tenants
                siguen viendo el tuyo.
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  setForm((f) => ({
                    ...formFrom({ ...initial, ...initial.original! }, nextPosition),
                    position: f.position,
                    imageKey: f.imageKey,
                    imageUrl: f.imageUrl,
                    videoUrl: f.videoUrl,
                    published: f.published,
                  }))
                }
              >
                Cargar el texto actual de la aplicación
              </Button>
            </div>
          )}
          {!custom && initial?.original && initial.edited && (
            <details className="rounded-md border px-3 py-2 text-xs">
              <summary className="cursor-pointer font-medium">Ver el texto original</summary>
              <div className="mt-2 space-y-1 text-muted-foreground">
                <p className="font-medium text-foreground">{initial.original.title}</p>
                <p>{initial.original.summary}</p>
                <ol className="list-decimal space-y-0.5 pl-5">
                  {initial.original.steps.map((st, i) => (
                    <li key={i}>
                      <StepPreview step={st} />
                    </li>
                  ))}
                </ol>
              </div>
            </details>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ht-id">Identificador</Label>
              <Input
                id="ht-id"
                value={form.id}
                disabled={!isNew}
                placeholder="mi-guia"
                onChange={(e) => set('id', e.target.value.toLowerCase())}
                className="text-base sm:text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Se enlaza como <code>/help#{form.id || 'identificador'}</code>; no se puede cambiar.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label>Grupo</Label>
              <Select value={form.group} onValueChange={(v) => set('group', v as HelpTopicGroup)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HELP_TOPIC_GROUPS.map((g) => (
                    <SelectItem key={g} value={g}>
                      {g}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ht-title">Título</Label>
            <Input
              id="ht-title"
              value={form.title}
              maxLength={120}
              onChange={(e) => set('title', e.target.value)}
              className="text-base sm:text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ht-summary">Resumen</Label>
            <Input
              id="ht-summary"
              value={form.summary}
              maxLength={300}
              onChange={(e) => set('summary', e.target.value)}
              className="text-base sm:text-sm"
            />
          </div>

          <div className="space-y-2">
            <Label>Pasos</Label>
            <p className="text-xs text-muted-foreground">
              Admiten <code>**negrita**</code> y enlaces a pantallas del panel con{' '}
              <code>[texto](/pantalla)</code>.
            </p>
            {form.steps.map((step, i) => (
              <div key={i} className="flex items-start gap-2">
                <span className="mt-2 w-5 text-right text-sm text-muted-foreground">{i + 1}.</span>
                <Textarea
                  value={step}
                  rows={2}
                  maxLength={400}
                  aria-label={`Paso ${i + 1}`}
                  onChange={(e) =>
                    set(
                      'steps',
                      form.steps.map((s, idx) => (idx === i ? e.target.value : s)),
                    )
                  }
                  className="text-base sm:text-sm"
                />
                <div className="flex flex-col">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label="Subir"
                    onClick={() => set('steps', move(form.steps, i, -1))}
                  >
                    <ArrowUp className="size-3.5" aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label="Bajar"
                    onClick={() => set('steps', move(form.steps, i, 1))}
                  >
                    <ArrowDown className="size-3.5" aria-hidden />
                  </Button>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Quitar el paso"
                  disabled={form.steps.length === 1}
                  onClick={() =>
                    set(
                      'steps',
                      form.steps.filter((_, idx) => idx !== i),
                    )
                  }
                >
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </div>
            ))}
            {form.steps.length < 12 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => set('steps', [...form.steps, ''])}
              >
                <Plus className="mr-1 size-4" aria-hidden />
                Añadir paso
              </Button>
            )}
          </div>

          <div className="space-y-2">
            <Label>Enlaces</Label>
            <p className="text-xs text-muted-foreground">
              Solo a pantallas del panel: empiezan por «/» (por ejemplo, <code>/contracts</code>).
            </p>
            {form.links.map((link, i) => (
              <div key={i} className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  value={link.label}
                  placeholder="Texto"
                  aria-label={`Texto del enlace ${i + 1}`}
                  maxLength={60}
                  onChange={(e) =>
                    set(
                      'links',
                      form.links.map((l, idx) => (idx === i ? { ...l, label: e.target.value } : l)),
                    )
                  }
                  className="text-base sm:text-sm"
                />
                <div className="flex items-center gap-2">
                  <Input
                    value={link.href}
                    placeholder="/ruta"
                    aria-label={`Dirección del enlace ${i + 1}`}
                    onChange={(e) =>
                      set(
                        'links',
                        form.links.map((l, idx) =>
                          idx === i ? { ...l, href: e.target.value } : l,
                        ),
                      )
                    }
                    className="text-base sm:text-sm"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Quitar el enlace"
                    onClick={() =>
                      set(
                        'links',
                        form.links.filter((_, idx) => idx !== i),
                      )
                    }
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
              </div>
            ))}
            {form.links.length < 8 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => set('links', [...form.links, { label: '', href: '/' }])}
              >
                <Plus className="mr-1 size-4" aria-hidden />
                Añadir enlace
              </Button>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ht-keywords">Palabras clave</Label>
              <Input
                id="ht-keywords"
                value={form.keywords}
                maxLength={300}
                placeholder="Palabras que también la encuentran"
                onChange={(e) => set('keywords', e.target.value)}
                className="text-base sm:text-sm"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Función del plan</Label>
              <Select
                value={form.feature ?? NO_FEATURE}
                onValueChange={(v) =>
                  set('feature', v === NO_FEATURE ? null : (v as TenantFeature))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_FEATURE}>Ninguna (todos los planes)</SelectItem>
                  {offerableFeatures([form.feature]).map((f) => (
                    <SelectItem key={f} value={f}>
                      {FEATURE_LABELS[f]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-2">
            <Label>Imagen</Label>
            {form.imageUrl ? (
              <div className="space-y-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={form.imageUrl}
                  alt=""
                  className="max-h-48 rounded-md border object-contain"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setForm((f) => ({ ...f, imageKey: null, imageUrl: null }))}
                >
                  Quitar la imagen
                </Button>
              </div>
            ) : (
              <Input
                type="file"
                accept={HELP_IMAGE_MIME_TYPES.join(',')}
                disabled={disabled || upload.isPending}
                onChange={(e) => void onImage(e.target.files?.[0])}
              />
            )}
            <p className="text-xs text-muted-foreground">PNG, JPG o WebP, hasta 2 MB.</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ht-video">Vídeo</Label>
            <Input
              id="ht-video"
              value={form.videoUrl}
              placeholder="https://www.youtube.com/watch?v=…"
              onChange={(e) => set('videoUrl', e.target.value)}
              className="text-base sm:text-sm"
              aria-invalid={!videoValid}
            />
            <p
              className={videoValid ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}
            >
              {videoValid
                ? 'Enlace de YouTube o Vimeo. Se ve al pulsar «Ver vídeo» en la guía.'
                : 'Solo vídeos de YouTube o Vimeo.'}
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="ht-position">Orden en su grupo</Label>
              <Input
                id="ht-position"
                type="number"
                min={0}
                step={10}
                value={form.position}
                onChange={(e) => set('position', e.target.value)}
                className="text-base sm:text-sm"
              />
              <p className="text-xs text-muted-foreground">
                Más bajo, más arriba. También puedes moverla con las flechas de la lista.
              </p>
            </div>
            {custom && (
              <label className="flex items-center gap-2 self-center text-sm">
                <Checkbox
                  checked={form.published}
                  onCheckedChange={(v) => set('published', v === true)}
                />
                Publicada (la ven los tenants)
              </label>
            )}
          </div>
        </fieldset>
        <div className="space-y-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowPreview((v) => !v)}
            aria-expanded={showPreview}
          >
            {showPreview ? 'Ocultar la vista previa' : 'Ver cómo la verá el tenant'}
          </Button>
          {showPreview && (
            <div className="space-y-2 rounded-md border p-3 text-sm">
              <p className="font-semibold">{form.title || 'Sin título'}</p>
              <p className="text-muted-foreground">{form.summary}</p>
              <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                {form.steps
                  .filter((st) => st.trim())
                  .map((st, i) => (
                    <li key={i}>
                      <StepPreview step={st} />
                    </li>
                  ))}
              </ol>
              {form.imageUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={form.imageUrl}
                  alt=""
                  className="max-h-48 rounded-md border object-contain"
                />
              )}
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-primary">
                {form.links
                  .filter((l) => l.label.trim())
                  .map((l, i) => (
                    <span key={i} className="underline">
                      {l.label}
                    </span>
                  ))}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => void requestClose()}>
            {canEdit ? 'Cancelar' : 'Cerrar'}
          </Button>
          {canEdit && (
            <Button onClick={() => void onSave()} disabled={saving || upload.isPending}>
              {saving && <Loader2 className="mr-1 size-4 animate-spin" aria-hidden />}
              Guardar
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
