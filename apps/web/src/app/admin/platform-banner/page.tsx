'use client';

import {
  PLATFORM_BANNER_AUDIENCE_LABELS,
  PLATFORM_BANNER_AUDIENCE_STATES,
  type AdminPlatformBannerDto,
  type PlatformBannerAudienceState,
  type UpsertPlatformBannerInput,
} from '@storageos/shared';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { useConfirm } from '@/components/confirm-provider';
import { DateTimeSelect } from '@/components/date-time-select';
import { PlatformBannerPreview } from '@/components/layout/platform-banner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import {
  useAdminBanners,
  useBannerPlans,
  useDeleteBanner,
  useSaveBanner,
} from '@/lib/admin/comms-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDateTime } from '@/lib/format';

const LEVELS = [
  { value: 'critical', label: 'Crítico' },
  { value: 'warning', label: 'Aviso' },
  { value: 'info', label: 'Información' },
] as const;

const LEVEL_LABEL: Record<string, string> = {
  critical: 'Crítico',
  warning: 'Aviso',
  info: 'Información',
};

const EMPTY: UpsertPlatformBannerInput = {
  message: '',
  level: 'info',
  enabled: true,
  startsAt: null,
  endsAt: null,
  dismissible: true,
  linkUrl: null,
  linkLabel: null,
  plans: [],
  statuses: [],
  priority: 0,
  showAgain: false,
};

/** Zona horaria del navegador (las fechas se eligen y se ven en ella). */
function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return 'tu zona horaria';
  }
}

function stateBadge(b: AdminPlatformBannerDto): { label: string; live: boolean } {
  switch (b.state) {
    case 'live':
      return { label: 'Se ve ahora', live: true };
    case 'scheduled':
      return { label: 'Programado', live: false };
    case 'ended':
      return { label: 'Terminado', live: false };
    default:
      return { label: 'Apagado', live: false };
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export default function AdminPlatformBannerPage() {
  const banners = useAdminBanners();
  const plans = useBannerPlans();
  const del = useDeleteBanner();
  const confirm = useConfirm();
  const canEdit = useIsSuperadmin();
  const [editing, setEditing] = useState<AdminPlatformBannerDto | 'new' | null>(null);
  const planName = (slug: string) => plans.data?.find((p) => p.slug === slug)?.name ?? slug;

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Banners y avisos</h1>
          <p className="text-sm text-muted-foreground">
            Se ven en la parte superior del panel de los tenants, de uno en uno: primero los
            críticos, luego los avisos y luego la información; a igual nivel, el de más prioridad.
            Cuando un usuario cierra uno, le aparece el siguiente.
          </p>
        </div>
        <Button disabled={!canEdit} onClick={() => setEditing('new')}>
          <Plus className="mr-1.5 size-4" /> Nuevo banner
        </Button>
      </div>

      {banners.isLoading ? (
        <div className="flex h-40 items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : banners.isError ? (
        <div className="space-y-3 rounded-md border border-destructive/40 bg-card px-4 py-10 text-center text-sm">
          <p>No se pudieron cargar los banners.</p>
          <Button variant="outline" size="sm" onClick={() => void banners.refetch()}>
            Reintentar
          </Button>
        </div>
      ) : (banners.data ?? []).length === 0 ? (
        <p className="rounded-md border bg-card px-4 py-12 text-center text-sm text-muted-foreground">
          No hay banners.
        </p>
      ) : (
        <ul className="divide-y rounded-md border bg-card">
          {(banners.data ?? []).map((b) => {
            const badge = stateBadge(b);
            return (
              <li key={b.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={badge.live ? 'default' : 'outline'}>{badge.label}</Badge>
                  <Badge variant="outline">{LEVEL_LABEL[b.level] ?? b.level}</Badge>
                  <span className="min-w-0 text-xs text-muted-foreground">
                    Prioridad {b.priority}
                    {b.startsAt ? ` · desde ${formatDateTime(b.startsAt)}` : ''}
                    {b.endsAt ? ` · hasta ${formatDateTime(b.endsAt)}` : ''}
                    {b.plans.length
                      ? ` · planes: ${b.plans
                          .map((s) =>
                            b.unknownPlans.includes(s) ? `${s} (ya no existe)` : planName(s),
                          )
                          .join(', ')}`
                      : ''}
                    {' · '}
                    {b.statuses.length
                      ? b.statuses
                          .map(
                            (s) =>
                              PLATFORM_BANNER_AUDIENCE_LABELS[s as PlatformBannerAudienceState] ??
                              s,
                          )
                          .join(', ')
                      : 'todos salvo los dados de baja'}
                  </span>
                  <div className="ml-auto flex gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Editar"
                      title="Editar"
                      disabled={!canEdit}
                      onClick={() => setEditing(b)}
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Borrar"
                      title="Borrar"
                      disabled={!canEdit || del.isPending}
                      onClick={async () => {
                        if (!(await confirm({ title: '¿Borrar este banner?', destructive: true })))
                          return;
                        del.mutate(b.id, {
                          onSuccess: () => toast.success('Banner borrado.'),
                          onError: (err) =>
                            toast.error(
                              err instanceof ApiError
                                ? err.body.message
                                : 'No se pudo borrar el banner.',
                            ),
                        });
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {b.reach === 0
                    ? 'Ahora mismo no le toca a ningún tenant.'
                    : `Le toca a ${plural(b.reach, 'tenant', 'tenants')}.`}
                  {b.dismissedCount > 0
                    ? ` Lo han cerrado ${plural(b.dismissedCount, 'usuario', 'usuarios')}.`
                    : ''}
                </p>
                {b.shadowedBy && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    Tapado por «{b.shadowedBy.message}»
                    {b.shadowedBy.dismissible
                      ? ': cada usuario lo verá cuando cierre ese.'
                      : ': no se verá mientras ese siga activo.'}
                  </p>
                )}
                <div className="overflow-hidden rounded-md border">
                  <PlatformBannerPreview banner={{ ...b, updatedAt: b.contentUpdatedAt }} />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <BannerDialog
          banner={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function initialForm(banner: AdminPlatformBannerDto | null): UpsertPlatformBannerInput {
  if (!banner) return EMPTY;
  return {
    message: banner.message,
    level: banner.level,
    enabled: banner.enabled,
    startsAt: banner.startsAt,
    endsAt: banner.endsAt,
    dismissible: banner.dismissible,
    linkUrl: banner.linkUrl,
    linkLabel: banner.linkLabel,
    plans: banner.plans,
    statuses: banner.statuses as UpsertPlatformBannerInput['statuses'],
    priority: banner.priority,
    showAgain: false,
  };
}

function BannerDialog({
  banner,
  onClose,
}: {
  banner: AdminPlatformBannerDto | null;
  onClose: () => void;
}) {
  const save = useSaveBanner();
  const plans = useBannerPlans();
  const confirm = useConfirm();
  const initial = useMemo(() => initialForm(banner), [banner]);
  const [form, setForm] = useState<UpsertPlatformBannerInput>(initial);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const zone = useMemo(browserZone, []);
  const toggle = <T extends string>(list: T[], v: T): T[] =>
    list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

  // Planes que se pueden elegir: los activos y los que ya tiene el banner.
  const planOptions = [
    ...(plans.data ?? [])
      .filter((p) => p.isActive || form.plans.includes(p.slug))
      .map((p) => ({
        slug: p.slug,
        label: p.isActive ? p.name : `${p.name} (desactivado)`,
      })),
    ...form.plans
      .filter((s) => !(plans.data ?? []).some((p) => p.slug === s))
      .map((s) => ({ slug: s, label: `${s} (ya no existe)` })),
  ];
  const endsInPast = !!form.endsAt && new Date(form.endsAt).getTime() <= Date.now();

  async function requestClose() {
    if (
      dirty &&
      !(await confirm({
        title: '¿Salir sin guardar?',
        description: 'Se perderán los cambios del banner.',
        confirmLabel: 'Salir sin guardar',
        destructive: true,
      }))
    ) {
      return;
    }
    onClose();
  }

  async function onSave() {
    try {
      await save.mutateAsync({ ...(banner ? { id: banner.id } : {}), input: form });
      toast.success('Banner guardado.');
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && void requestClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{banner ? 'Editar banner' : 'Nuevo banner'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="bn-msg">Mensaje</Label>
            <Textarea
              id="bn-msg"
              rows={2}
              maxLength={500}
              value={form.message}
              onChange={(e) => setForm({ ...form, message: e.target.value })}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="bn-level">Nivel</Label>
              <Select
                value={form.level}
                onValueChange={(v) =>
                  setForm({ ...form, level: v as UpsertPlatformBannerInput['level'] })
                }
              >
                <SelectTrigger id="bn-level">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LEVELS.map((l) => (
                    <SelectItem key={l.value} value={l.value}>
                      {l.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bn-prio">Prioridad (0-100)</Label>
              <Input
                id="bn-prio"
                type="number"
                min={0}
                max={100}
                value={form.priority}
                onChange={(e) =>
                  setForm({
                    ...form,
                    priority: Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0))),
                  })
                }
              />
            </div>
            <label className="flex items-center gap-2 pt-6 text-sm">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              Activado
            </label>
          </div>
          <p className="text-xs text-muted-foreground">
            El nivel manda: un crítico se ve antes que cualquier aviso o información, tenga la
            prioridad que tenga. La prioridad ordena los del mismo nivel.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bn-link">Enlace (opcional)</Label>
              <Input
                id="bn-link"
                placeholder="/settings/saas-billing o https://…"
                value={form.linkUrl ?? ''}
                onChange={(e) => setForm({ ...form, linkUrl: e.target.value.trim() || null })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bn-link-label">Texto del enlace</Label>
              <Input
                id="bn-link-label"
                maxLength={40}
                placeholder="Ver más"
                value={form.linkLabel ?? ''}
                onChange={(e) => setForm({ ...form, linkLabel: e.target.value || null })}
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <fieldset className="space-y-1.5">
                <legend className="text-sm font-medium">Empieza a verse (opcional)</legend>
                <DateTimeSelect
                  value={form.startsAt}
                  around
                  clearable
                  labelSuffix="de inicio"
                  onChange={(startsAt) => setForm({ ...form, startsAt })}
                />
              </fieldset>
              <fieldset className="space-y-1.5">
                <legend className="text-sm font-medium">Deja de verse (opcional)</legend>
                <DateTimeSelect
                  value={form.endsAt}
                  around
                  clearable
                  labelSuffix="de fin"
                  onChange={(endsAt) => setForm({ ...form, endsAt })}
                />
              </fieldset>
            </div>
            <p className="text-xs text-muted-foreground">Horas en tu zona horaria ({zone}).</p>
            {endsInPast && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                La fecha de fin ya ha pasado: no lo verá nadie.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium" id="bn-plans">
              Solo para estos planes (vacío = todos)
            </p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="bn-plans">
              {planOptions.map((p) => (
                <button
                  key={p.slug}
                  type="button"
                  aria-pressed={form.plans.includes(p.slug)}
                  onClick={() => setForm({ ...form, plans: toggle(form.plans, p.slug) })}
                  className={`rounded-full border px-2.5 py-1 text-xs ${form.plans.includes(p.slug) ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium" id="bn-states">
              Solo para tenants en esta situación
            </p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="bn-states">
              {PLATFORM_BANNER_AUDIENCE_STATES.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={form.statuses.includes(s)}
                  onClick={() => setForm({ ...form, statuses: toggle(form.statuses, s) })}
                  className={`rounded-full border px-2.5 py-1 text-xs ${form.statuses.includes(s) ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
                >
                  {PLATFORM_BANNER_AUDIENCE_LABELS[s]}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              Sin ninguna marcada, lo ven todos salvo los dados de baja. La cuenta de demostración
              de los comerciales no ve banners.
            </p>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={form.dismissible && form.level !== 'critical'}
              disabled={form.level === 'critical'}
              onChange={(e) => setForm({ ...form, dismissible: e.target.checked })}
            />
            Cada usuario puede cerrarlo
            {form.level === 'critical' && (
              <span className="text-xs text-muted-foreground">(los críticos no se cierran)</span>
            )}
          </label>
          {banner && form.dismissible && form.level !== 'critical' && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.showAgain}
                onChange={(e) => setForm({ ...form, showAgain: e.target.checked })}
              />
              <span>
                Volver a enseñarlo a quien ya lo cerró
                <span className="block text-xs text-muted-foreground">
                  Si cambias el texto, el nivel o el enlace vuelve a verse solo; la prioridad, el
                  público o las fechas no.
                </span>
              </span>
            </label>
          )}
          {form.message.trim() && (
            <div className="overflow-hidden rounded-md border">
              <PlatformBannerPreview
                banner={{
                  id: 'preview',
                  message: form.message,
                  level: form.level,
                  enabled: true,
                  linkUrl: form.linkUrl,
                  linkLabel: form.linkLabel,
                  endsAt: form.endsAt,
                  dismissible: form.dismissible,
                  updatedAt: '',
                }}
              />
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => void requestClose()}>
            Cancelar
          </Button>
          <Button
            disabled={form.message.trim().length < 3 || save.isPending || (!!banner && !dirty)}
            onClick={() => void onSave()}
          >
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
