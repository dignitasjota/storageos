'use client';

import {
  FEATURE_LABELS,
  PRODUCT_UPDATE_CATEGORY_LABELS,
  PRODUCT_UPDATE_IMAGE_MAX_BYTES,
  PRODUCT_UPDATE_IMAGE_MIME_TYPES,
  PRODUCT_UPDATE_ROLE_LABELS,
  ProductUpdateCategoryEnum,
  offerableFeatures,
  UserRoles,
  formatSpainDateTime,
  productUpdateHref,
  type AdminProductUpdateDto,
  type ProductUpdateCategory,
  type TenantFeature,
  type UserRole,
} from '@storageos/shared';
import {
  BarChart3,
  Link2,
  Loader2,
  Pencil,
  Plus,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { ProductUpdatesDigestCard } from '@/components/admin/product-updates/digest-card';
import { ProductUpdateStatsDialog } from '@/components/admin/product-updates/update-stats-dialog';
import { useConfirm } from '@/components/confirm-provider';
import { DateTimeSelect } from '@/components/date-time-select';
import { MarkdownView } from '@/components/public/markdown-view';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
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
import { adminApiFetch } from '@/lib/admin/api';
import {
  useAdminProductUpdates,
  useAdminSubscriptionPlans,
  useDeleteProductUpdate,
  useSaveProductUpdate,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatCount, formatDate, formatPct } from '@/lib/format';
import { compressImage } from '@/lib/images/compress';
import { uploadToStorage } from '@/lib/upload';

const NO_FEATURE = '__none__';

interface FormState {
  title: string;
  body: string;
  category: ProductUpdateCategory;
  feature: TenantFeature | null;
  link: string;
  highlighted: boolean;
  publishAt: string | null;
  imageKey: string | null;
  imageUrl: string | null;
  targetPlans: string[];
  targetRoles: UserRole[];
}

const EMPTY: FormState = {
  title: '',
  body: '',
  category: 'new',
  feature: null,
  link: '',
  highlighted: false,
  publishAt: null,
  imageKey: null,
  imageUrl: null,
  targetPlans: [],
  targetRoles: [],
};

/** «1 usuario», «3 usuarios». */
function users(n: number): string {
  return `${n} ${n === 1 ? 'usuario' : 'usuarios'}`;
}

/** Añade o quita un valor de una lista (casillas de selección múltiple). */
function toggle<T>(list: T[], value: T, on: boolean): T[] {
  return on ? [...new Set([...list, value])] : list.filter((v) => v !== value);
}

/** «Novedades» que ven todos los tenants en su panel. */
export default function AdminProductUpdatesPage() {
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const updates = useAdminProductUpdates();
  const remove = useDeleteProductUpdate();
  const plans = useAdminSubscriptionPlans();
  const planName = (slug: string) => plans.data?.find((p) => p.slug === slug)?.name ?? slug;
  const [editing, setEditing] = useState<AdminProductUpdateDto | 'new' | null>(null);
  const [statsOf, setStatsOf] = useState<AdminProductUpdateDto | null>(null);

  async function copyLink(u: AdminProductUpdateDto) {
    const url = `${window.location.origin}${productUpdateHref(u.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Enlace copiado: lleva a la novedad en el panel del tenant.');
    } catch {
      toast.error(`No se pudo copiar. El enlace es ${url}`);
    }
  }

  async function onDelete(u: AdminProductUpdateDto) {
    if (
      !(await confirm({
        title: `¿Borrar «${u.title}»? Desaparece del panel de los tenants.`,
        destructive: true,
      }))
    )
      return;
    try {
      await remove.mutateAsync(u.id);
      toast.success('Novedad borrada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo borrar.');
    }
  }

  if (updates.isError) return <AdminError onRetry={() => void updates.refetch()} />;

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Novedades</h1>
          <p className="text-sm text-muted-foreground">
            Lo que publiques aquí aparece en «Novedades» del panel de los tenants, con un aviso en
            el menú hasta que lo abren. El día 2 de cada mes les llega por correo el resumen del mes
            anterior, con cada título enlazado a su novedad.
          </p>
          {!canEdit && (
            <p className="mt-1 text-xs text-muted-foreground">
              Con el rol de soporte solo puedes consultarlas: escribirlas, probar y enviar el
              resumen es del rol superadmin.
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!canEdit} onClick={() => setEditing('new')}>
            <Plus className="mr-1 size-4" />
            Nueva
          </Button>
        </div>
      </div>

      <ProductUpdatesDigestCard canEdit={canEdit} />

      {updates.isLoading ? (
        <div className="flex justify-center py-10">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : (updates.data ?? []).length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Aún no has escrito ninguna novedad.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {updates.data!.map((u) => (
            <Card key={u.id}>
              <CardContent className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{u.title}</span>
                    {u.scheduled && u.publishedAt ? (
                      <Badge variant="outline">
                        Se publica el {formatSpainDateTime(u.publishedAt)} (hora de España)
                      </Badge>
                    ) : u.publishedAt ? (
                      <Badge variant="secondary">Publicada el {formatDate(u.publishedAt)}</Badge>
                    ) : u.wentLive ? (
                      <Badge variant="outline">Despublicada</Badge>
                    ) : (
                      <Badge variant="outline">Borrador</Badge>
                    )}
                    {u.highlighted && <Badge>Destacada</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {PRODUCT_UPDATE_CATEGORY_LABELS[u.category]}
                    {u.feature ? ` · ${FEATURE_LABELS[u.feature]}` : ''}
                    {u.authorName ? ` · ${u.authorName}` : ''}
                  </p>
                  {u.publishedAt && !u.scheduled && (
                    <p className="text-xs text-muted-foreground">
                      La han visto {formatCount(u.seenBy)} de {users(u.audience)}
                      {u.audience > 0 ? ` (${formatPct((u.seenBy / u.audience) * 100, 0)})` : ''}
                      {u.clicks.view ? ` · «Ver» ${formatCount(u.clicks.view)}` : ''}
                      {u.clicks.trial ? ` · «Probar gratis» ${formatCount(u.clicks.trial)}` : ''}
                      {u.clicks.plans ? ` · «Ver planes» ${formatCount(u.clicks.plans)}` : ''}
                      {u.clicks.email ? ` · desde el correo ${formatCount(u.clicks.email)}` : ''}
                    </p>
                  )}
                  {(u.targetPlans.length > 0 || u.targetRoles.length > 0) && (
                    <p className="text-xs text-muted-foreground">
                      Solo para{' '}
                      {[
                        u.targetPlans.length > 0
                          ? `plan ${u.targetPlans.map(planName).join(', ')}`
                          : null,
                        u.targetRoles.length > 0
                          ? u.targetRoles
                              .map((r) => PRODUCT_UPDATE_ROLE_LABELS[r].toLowerCase())
                              .join(', ')
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                  {u.publishedAt && !u.scheduled && (
                    <p
                      className="flex items-center gap-3 text-xs text-muted-foreground"
                      aria-label={`${u.helpfulUp} les ha sido útil y ${u.helpfulDown} no`}
                    >
                      <span className="flex items-center gap-1" title="Les ha sido útil">
                        <ThumbsUp className="size-3.5" />
                        {u.helpfulUp}
                      </span>
                      <span className="flex items-center gap-1" title="No les ha sido útil">
                        <ThumbsDown className="size-3.5" />
                        {u.helpfulDown}
                      </span>
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-1">
                  {u.publishedAt && (
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Copiar el enlace a esta novedad"
                      title="Copiar el enlace a esta novedad"
                      onClick={() => void copyLink(u)}
                    >
                      <Link2 className="size-4" />
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Cifras"
                    title="Cifras"
                    onClick={() => setStatsOf(u)}
                  >
                    <BarChart3 className="size-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Editar"
                    title="Editar"
                    disabled={!canEdit}
                    onClick={() => setEditing(u)}
                  >
                    <Pencil className="size-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label="Borrar"
                    title="Borrar"
                    disabled={!canEdit}
                    onClick={() => void onDelete(u)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {statsOf && <ProductUpdateStatsDialog update={statsOf} onClose={() => setStatsOf(null)} />}

      {editing && (
        <ProductUpdateDialog
          initial={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function ProductUpdateDialog({
  initial,
  onClose,
}: {
  initial: AdminProductUpdateDto | null;
  onClose: () => void;
}) {
  const save = useSaveProductUpdate();
  const confirm = useConfirm();
  const startForm = useMemo<FormState>(
    () =>
      initial
        ? {
            title: initial.title,
            body: initial.body,
            category: initial.category,
            feature: initial.feature,
            link: initial.link ?? '',
            highlighted: initial.highlighted,
            publishAt: initial.scheduled ? initial.publishedAt : null,
            imageKey: null,
            imageUrl: initial.imageUrl,
            targetPlans: initial.targetPlans,
            targetRoles: initial.targetRoles,
          }
        : EMPTY,
    [initial],
  );
  const [form, setForm] = useState<FormState>(startForm);
  const plans = useAdminSubscriptionPlans();
  const [preview, setPreview] = useState(false);
  const [uploading, setUploading] = useState(false);
  // undefined = no tocar la captura; null = quitarla.
  const [imageKey, setImageKey] = useState<string | null | undefined>(undefined);

  // Una novedad que ya vieron los tenants no se programa: al volver a
  // publicarla conserva su fecha.
  const canSchedule = !initial?.wentLive;
  // Fecha elegida que ya ha pasado (p. ej. hoy a las 09:00 cuando son las 14:00):
  // se publica ahora con la fecha de ahora.
  const scheduleInPast = !!form.publishAt && new Date(form.publishAt) <= new Date();
  const dirty = imageKey !== undefined || JSON.stringify(form) !== JSON.stringify(startForm);

  async function requestClose() {
    if (
      dirty &&
      !(await confirm({
        title: '¿Salir sin guardar?',
        description: 'Se perderán los cambios de esta novedad.',
        confirmLabel: 'Salir sin guardar',
        destructive: true,
      }))
    )
      return;
    onClose();
  }

  async function onImage(picked: File | undefined) {
    if (!picked) return;
    if (!(PRODUCT_UPDATE_IMAGE_MIME_TYPES as readonly string[]).includes(picked.type)) {
      toast.error('La captura debe ser PNG, JPG o WebP.');
      return;
    }
    setUploading(true);
    try {
      // Una captura Retina en PNG pasa a menudo de los 5 MB: se reduce antes.
      const file = await compressImage(picked);
      if (file.size > PRODUCT_UPDATE_IMAGE_MAX_BYTES) {
        toast.error('La captura no puede pasar de 5 MB.');
        return;
      }
      const up = await adminApiFetch<{
        uploadUrl: string;
        key: string;
        requiredHeaders: Record<string, string>;
        formFields: Record<string, string> | null;
      }>('/admin/product-updates/image-upload-url', {
        method: 'POST',
        json: { mimeType: file.type, sizeBytes: file.size },
      });
      const put = await uploadToStorage(up, file);
      if (!put.ok) throw new Error('upload');
      setImageKey(up.key);
      setForm((f) => ({ ...f, imageUrl: URL.createObjectURL(file) }));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo subir la captura.');
    } finally {
      setUploading(false);
    }
  }

  async function submit(published: boolean) {
    try {
      const saved = await save.mutateAsync({
        ...(initial ? { id: initial.id } : {}),
        input: {
          title: form.title,
          body: form.body,
          category: form.category,
          feature: form.feature,
          link: form.link.trim() || null,
          published,
          highlighted: form.highlighted,
          publishAt: canSchedule && !scheduleInPast ? form.publishAt : null,
          targetPlans: form.targetPlans,
          targetRoles: form.targetRoles,
          ...(imageKey !== undefined ? { imageKey } : {}),
        },
      });
      toast.success(
        !published
          ? initial?.publishedAt
            ? 'Despublicada: los tenants ya no la ven.'
            : 'Guardada como borrador.'
          : saved.scheduled && saved.publishedAt
            ? `Se publicará el ${formatSpainDateTime(saved.publishedAt)} (hora de España).`
            : 'Novedad publicada.',
      );
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  const valid = form.title.trim().length >= 3 && form.body.trim().length >= 3;

  return (
    <Dialog open onOpenChange={(open) => !open && void requestClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{initial ? 'Editar novedad' : 'Nueva novedad'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="pu-title">Título</Label>
            <Input
              id="pu-title"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              className="text-base sm:text-sm"
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Tipo</Label>
              <Select
                value={form.category}
                onValueChange={(v) => setForm({ ...form, category: v as ProductUpdateCategory })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ProductUpdateCategoryEnum.options.map((c) => (
                    <SelectItem key={c} value={c}>
                      {PRODUCT_UPDATE_CATEGORY_LABELS[c]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Funcionalidad de pago (opcional)</Label>
              <Select
                value={form.feature ?? NO_FEATURE}
                onValueChange={(v) =>
                  setForm({ ...form, feature: v === NO_FEATURE ? null : (v as TenantFeature) })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_FEATURE}>Ninguna (para todos)</SelectItem>
                  {offerableFeatures([form.feature]).map((f) => (
                    <SelectItem key={f} value={f}>
                      {FEATURE_LABELS[f]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pu-link">Enlace dentro del panel (opcional)</Label>
            <Input
              id="pu-link"
              placeholder="/settings/web"
              value={form.link}
              onChange={(e) => setForm({ ...form, link: e.target.value })}
              className="text-base sm:text-sm"
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="pu-body">Texto (Markdown)</Label>
              <Button type="button" size="sm" variant="ghost" onClick={() => setPreview(!preview)}>
                {preview ? 'Editar' : 'Vista previa'}
              </Button>
            </div>
            {preview ? (
              <div className="min-h-40 space-y-2 rounded-md border p-3">
                <p className="font-medium">{form.title || 'Sin título'}</p>
                <MarkdownView content={form.body || '_Sin texto_'} />
                {form.imageUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={form.imageUrl} alt="" className="w-full rounded-md border" />
                )}
                {form.feature && (
                  <p className="rounded-md bg-muted px-3 py-2 text-xs">
                    Así lo ve un tenant sin la función: {FEATURE_LABELS[form.feature]} no está en tu
                    plan. <span className="text-primary">Ver planes y extras</span>
                  </p>
                )}
                {form.link.trim() && (
                  <p className="text-xs text-primary">Botón «Ver» → {form.link.trim()}</p>
                )}
              </div>
            ) : (
              <Textarea
                id="pu-body"
                rows={10}
                value={form.body}
                onChange={(e) => setForm({ ...form, body: e.target.value })}
                className="text-base sm:text-sm"
              />
            )}
          </div>
          {form.feature && (
            <p className="text-xs text-muted-foreground">
              Los tenants que no la tengan verán un enlace a los planes y extras.
            </p>
          )}
          <div className="space-y-1.5">
            <Label>Captura (opcional)</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="w-60"
                disabled={uploading}
                onChange={(e) => void onImage(e.target.files?.[0])}
              />
              {form.imageUrl && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setImageKey(null);
                    setForm((f) => ({ ...f, imageUrl: null }));
                  }}
                >
                  Quitar
                </Button>
              )}
            </div>
            {form.imageUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={form.imageUrl} alt="" className="max-h-40 rounded-md border" />
            )}
          </div>
          <fieldset className="space-y-2 rounded-md border p-3">
            <legend className="px-1 text-sm font-medium">¿Para quién?</legend>
            <p className="text-xs text-muted-foreground">
              Sin marcar nada, la ven todos. Si marcas planes o roles, solo la ven (y cuenta como
              sin leer y destacada) los usuarios de esos planes y con esos roles.
            </p>
            <div className="space-y-1">
              <p className="text-xs font-medium">Planes</p>
              {plans.isLoading ? (
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              ) : (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {(plans.data ?? []).map((p) => (
                    <label key={p.slug} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={form.targetPlans.includes(p.slug)}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            targetPlans: toggle(form.targetPlans, p.slug, e.target.checked),
                          })
                        }
                      />
                      {p.name}
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium">Roles</p>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {UserRoles.map((r) => (
                  <label key={r} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={form.targetRoles.includes(r)}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          targetRoles: toggle(form.targetRoles, r, e.target.checked),
                        })
                      }
                    />
                    {PRODUCT_UPDATE_ROLE_LABELS[r]}
                  </label>
                ))}
              </div>
            </div>
          </fieldset>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={form.highlighted}
              onChange={(e) => setForm({ ...form, highlighted: e.target.checked })}
            />
            <span>Destacada: se enseña en un aviso al entrar al panel (una vez por usuario).</span>
          </label>
          {canSchedule ? (
            <div className="space-y-1.5">
              <Label>Publicar más adelante (opcional)</Label>
              <div className="flex flex-wrap items-center gap-2">
                <DateTimeSelect
                  value={form.publishAt}
                  onChange={(publishAt) => setForm({ ...form, publishAt })}
                />
                {form.publishAt && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setForm({ ...form, publishAt: null })}
                  >
                    Publicar al guardar
                  </Button>
                )}
              </div>
              {scheduleInPast && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  Esa hora ya ha pasado: se publicará ahora, con la fecha de ahora.
                </p>
              )}
            </div>
          ) : initial && !initial.publishedAt ? (
            <p className="text-xs text-muted-foreground">
              Ya la vieron los tenants: al volver a publicarla conserva su fecha y no se puede
              programar.
            </p>
          ) : null}
        </div>
        <DialogFooter className="gap-2">
          <Button
            variant="outline"
            disabled={!valid || save.isPending}
            onClick={() => void submit(false)}
          >
            {initial?.publishedAt ? 'Despublicar' : 'Guardar borrador'}
          </Button>
          <Button
            disabled={!valid || save.isPending || uploading}
            onClick={() => void submit(true)}
          >
            {initial?.publishedAt && !initial.scheduled
              ? 'Guardar'
              : form.publishAt && canSchedule && !scheduleInPast
                ? 'Programar'
                : form.publishAt && canSchedule
                  ? 'Publicar ahora'
                  : 'Publicar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
