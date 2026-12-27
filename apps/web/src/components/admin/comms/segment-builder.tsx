'use client';

import {
  AnnouncementSegmentSchema,
  FEATURE_LABELS,
  SEGMENT_BILLING_MODE_LABELS,
  SEGMENT_BILLING_MODES,
  SEGMENT_BILLING_STATE_LABELS,
  SEGMENT_BILLING_STATES,
  offerableFeatures,
  type AnnouncementPreviewDto,
  type AnnouncementSegment,
} from '@storageos/shared';
import { AlertTriangle, ListChecks, Loader2, Save, Trash2, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AudienceDialog } from '@/components/admin/comms/audience-dialog';
import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAnnouncementPreview,
  useDeleteSegment,
  useSaveSegment,
  useSavedSegments,
} from '@/lib/admin/comms-hooks';
import { useAdminAddons, useAdminSubscriptionPlans, useAdminTenantTags } from '@/lib/admin/hooks';
import { plural } from '@/lib/format';

const AUDIENCES = [
  { value: 'active', label: 'Activos' },
  { value: 'trial', label: 'En prueba' },
  { value: 'all', label: 'Activos y en prueba' },
] as const;

const HEALTH = [
  { value: 'healthy', label: 'Sana' },
  { value: 'warm', label: 'Tibia' },
  { value: 'at_risk', label: 'En riesgo' },
  { value: 'dormant', label: 'Dormida' },
] as const;

const NONE = '__none__';

function toggle<T>(list: T[] | undefined, value: T): T[] {
  const cur = list ?? [];
  return cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value];
}

/** Quita los filtros vacíos (para guardar y comparar). */
export function cleanSegment(s: AnnouncementSegment): AnnouncementSegment {
  const out: AnnouncementSegment = { audience: s.audience };
  if (s.tenantIds?.length) out.tenantIds = s.tenantIds;
  if (s.tag) out.tag = s.tag;
  if (s.plans?.length) out.plans = s.plans;
  if (s.addons?.length) out.addons = s.addons;
  if (s.missingAddons?.length) out.missingAddons = s.missingAddons;
  if (s.health?.length) out.health = s.health;
  if (s.inactiveDays) out.inactiveDays = s.inactiveDays;
  if (s.minFacilities != null) out.minFacilities = s.minFacilities;
  if (s.maxFacilities != null) out.maxFacilities = s.maxFacilities;
  if (s.includeExempt) out.includeExempt = true;
  if (s.billingStates?.length) out.billingStates = s.billingStates;
  if (s.billingModes?.length) out.billingModes = s.billingModes;
  if (s.features?.length) out.features = s.features;
  if (s.missingFeatures?.length) out.missingFeatures = s.missingFeatures;
  return out;
}

/** Quien se queda fuera del recuento y por qué (texto corto). */
function excludedSummary(p: AnnouncementPreviewDto): string[] {
  const out: string[] = [];
  if (p.optedOut) out.push(`${p.optedOut} de baja`);
  if (p.blocked) out.push(`${p.blocked} con la dirección bloqueada`);
  if (p.notActivated) out.push(plural(p.notActivated, 'sin activar', 'sin activar'));
  if (p.noRecipient) out.push(`${p.noRecipient} sin nadie a quien escribir`);
  if (p.exempt) out.push(plural(p.exempt, 'exenta fuera', 'exentas fuera'));
  if (p.demo) out.push('la demo fuera');
  return out;
}

function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`min-h-8 rounded-full border px-2.5 py-1 text-xs transition-colors ${
        active
          ? 'border-primary bg-primary text-primary-foreground'
          : 'bg-background hover:bg-muted'
      }`}
    >
      {children}
    </button>
  );
}

/** A quién va: público, filtros, segmentos guardados y recuento previo. */
export function SegmentBuilder({
  value,
  onChange,
  commercial,
  onCount,
  payingOnly = false,
}: {
  value: AnnouncementSegment;
  onChange: (s: AnnouncementSegment) => void;
  commercial: boolean;
  /** Solo cuentas que pagan (las encuestas). */
  payingOnly?: boolean;
  /** El recuento al día (null mientras no se sabe o si falla). */
  onCount?: (p: AnnouncementPreviewDto | null) => void;
}) {
  const confirm = useConfirm();
  const plans = useAdminSubscriptionPlans();
  const addonsQuery = useAdminAddons();
  const addons = { data: (addonsQuery.data ?? []).filter((a) => a.isActive) };
  const tags = useAdminTenantTags();
  const saved = useSavedSegments();
  const saveSegment = useSaveSegment();
  const deleteSegment = useDeleteSegment();
  const [segmentName, setSegmentName] = useState('');
  const [showAudience, setShowAudience] = useState(false);
  // Extras, funciones, salud, días sin entrar y locales: plegados salvo que se usen.
  const advancedCount =
    (value.addons?.length ?? 0) +
    (value.missingAddons?.length ?? 0) +
    (value.features?.length ?? 0) +
    (value.missingFeatures?.length ?? 0) +
    (value.health?.length ?? 0) +
    (value.inactiveDays ? 1 : 0) +
    (value.minFacilities != null ? 1 : 0) +
    (value.maxFacilities != null ? 1 : 0);
  const [showMore, setShowMore] = useState(advancedCount > 0);
  // Un segmento guardado o un borrador con esos filtros los enseña abiertos.
  useEffect(() => {
    if (advancedCount > 0) setShowMore(true);
  }, [advancedCount]);

  // El recuento se pide tras dejar de tocar los filtros.
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(cleanSegment(value)), 400);
    return () => clearTimeout(t);
  }, [value]);
  const preview = useAnnouncementPreview(debounced, commercial, true, payingOnly);
  const stale = JSON.stringify(debounced) !== JSON.stringify(cleanSegment(value));
  useEffect(() => {
    onCount?.(preview.isError || stale || !preview.data ? null : preview.data);
  }, [preview.data, preview.isError, stale, onCount]);

  const set = (patch: Partial<AnnouncementSegment>) => onChange({ ...value, ...patch });
  const selection = !!value.tenantIds?.length;

  return (
    <div className="space-y-4">
      {selection ? (
        <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
          {value.tenantIds?.length} tenant(s) elegidos desde la lista.{' '}
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => set({ tenantIds: undefined })}
          >
            Usar filtros
          </button>
        </p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Estado</Label>
              <Select
                value={value.audience}
                onValueChange={(v) => set({ audience: v as AnnouncementSegment['audience'] })}
              >
                <SelectTrigger aria-label="Estado de los tenants">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {AUDIENCES.map((a) => (
                    <SelectItem key={a.value} value={a.value}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Etiqueta</Label>
              <Select
                value={value.tag ?? NONE}
                onValueChange={(v) => set({ tag: v === NONE ? undefined : v })}
              >
                <SelectTrigger aria-label="Etiqueta">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Cualquiera</SelectItem>
                  {(tags.data ?? []).map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Plan</Label>
            <div className="flex flex-wrap gap-1.5">
              {(plans.data ?? []).map((p) => (
                <Chip
                  key={p.slug}
                  active={!!value.plans?.includes(p.slug)}
                  onClick={() => set({ plans: toggle(value.plans, p.slug) })}
                >
                  {p.name}
                </Chip>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Situación de cobro</Label>
              <div className="flex flex-wrap gap-1.5">
                {SEGMENT_BILLING_STATES.map((st) => (
                  <Chip
                    key={st}
                    active={!!value.billingStates?.includes(st)}
                    onClick={() => set({ billingStates: toggle(value.billingStates, st) })}
                  >
                    {SEGMENT_BILLING_STATE_LABELS[st]}
                  </Chip>
                ))}
              </div>
              {!!value.billingStates?.length && (
                <p className="text-xs text-muted-foreground">
                  {value.billingStates.includes('trial')
                    ? 'Incluye las cuentas en prueba.'
                    : 'Las cuentas en prueba quedan fuera salvo que elijas «En prueba».'}
                  {value.billingStates.includes('suspended')
                    ? ' Incluye a los suspendidos (normalmente nunca reciben nada).'
                    : ''}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Forma de cobro</Label>
              <div className="flex flex-wrap gap-1.5">
                {SEGMENT_BILLING_MODES.map((m) => (
                  <Chip
                    key={m}
                    active={!!value.billingModes?.includes(m)}
                    onClick={() => set({ billingModes: toggle(value.billingModes, m) })}
                  >
                    {SEGMENT_BILLING_MODE_LABELS[m]}
                  </Chip>
                ))}
              </div>
            </div>
          </div>

          {commercial && (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={!!value.includeExempt}
                onChange={(e) => set({ includeExempt: e.target.checked || undefined })}
              />
              <span>
                {payingOnly
                  ? 'Incluir las cuentas exentas (por defecto no entran: la encuesta mide a quien paga).'
                  : 'Incluir las cuentas exentas (por defecto solo reciben avisos de servicio, no lo comercial).'}{' '}
                La cuenta de demostración nunca lo recibe.
              </span>
            </label>
          )}

          <button
            type="button"
            className="text-sm text-primary hover:underline"
            aria-expanded={showMore}
            onClick={() => setShowMore((v) => !v)}
          >
            {showMore
              ? 'Menos filtros'
              : `Más filtros${advancedCount ? ` (${advancedCount})` : ''}`}
          </button>
          {showMore && (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Con el extra</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {(addons.data ?? []).map((a) => (
                      <Chip
                        key={a.slug}
                        active={!!value.addons?.includes(a.slug)}
                        onClick={() => set({ addons: toggle(value.addons, a.slug) })}
                      >
                        {a.name}
                      </Chip>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label>Sin el extra</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {(addons.data ?? []).map((a) => (
                      <Chip
                        key={a.slug}
                        active={!!value.missingAddons?.includes(a.slug)}
                        onClick={() => set({ missingAddons: toggle(value.missingAddons, a.slug) })}
                      >
                        {a.name}
                      </Chip>
                    ))}
                  </div>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>Con la función</Label>
                  <p className="text-xs text-muted-foreground">
                    Por su plan, un extra, una prueba o una cortesía.
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {offerableFeatures().map((f) => (
                      <Chip
                        key={f}
                        active={!!value.features?.includes(f)}
                        onClick={() => set({ features: toggle(value.features, f) })}
                      >
                        {FEATURE_LABELS[f]}
                      </Chip>
                    ))}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label>Sin la función</Label>
                  <p className="text-xs text-muted-foreground">
                    No la tienen de ninguna forma (ni por el plan).
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {offerableFeatures().map((f) => (
                      <Chip
                        key={f}
                        active={!!value.missingFeatures?.includes(f)}
                        onClick={() => set({ missingFeatures: toggle(value.missingFeatures, f) })}
                      >
                        {FEATURE_LABELS[f]}
                      </Chip>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label>Salud</Label>
                <div className="flex flex-wrap gap-1.5">
                  {HEALTH.map((h) => (
                    <Chip
                      key={h.value}
                      active={!!value.health?.includes(h.value)}
                      onClick={() => set({ health: toggle(value.health, h.value) })}
                    >
                      {h.label}
                    </Chip>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="seg-inactive">Sin entrar desde (días)</Label>
                  <Input
                    id="seg-inactive"
                    type="number"
                    min={1}
                    max={365}
                    value={value.inactiveDays ?? ''}
                    onChange={(e) =>
                      set({
                        inactiveDays: e.target.value
                          ? Math.min(365, Math.max(1, Number(e.target.value)))
                          : undefined,
                      })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="seg-min">Locales, mínimo</Label>
                  <Input
                    id="seg-min"
                    type="number"
                    min={0}
                    value={value.minFacilities ?? ''}
                    onChange={(e) =>
                      set({ minFacilities: e.target.value ? Number(e.target.value) : undefined })
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="seg-max">Locales, máximo</Label>
                  <Input
                    id="seg-max"
                    type="number"
                    min={0}
                    value={value.maxFacilities ?? ''}
                    onChange={(e) =>
                      set({ maxFacilities: e.target.value ? Number(e.target.value) : undefined })
                    }
                  />
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
        <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        {preview.isError ? (
          <span className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
            <AlertTriangle className="size-4" aria-hidden /> No se pudo calcular a quién llega.{' '}
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => void preview.refetch()}
            >
              Reintentar
            </button>
          </span>
        ) : preview.isFetching && !preview.data ? (
          <Loader2 className="size-4 animate-spin" />
        ) : (
          <span>
            <strong>{plural(preview.data?.tenants ?? 0, 'tenant', 'tenants')}</strong> ·{' '}
            <strong>{plural(preview.data?.recipients ?? 0, 'correo', 'correos')}</strong>
            {preview.data && excludedSummary(preview.data).length > 0
              ? ` · no lo reciben: ${excludedSummary(preview.data).join(', ')}`
              : ''}
          </span>
        )}
        {!preview.isError && preview.data && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => setShowAudience(true)}
          >
            <ListChecks className="mr-1 size-3.5" /> Ver a quién
          </Button>
        )}
        {!preview.isError && preview.data?.sample.length ? (
          <span className="w-full min-w-0 break-words text-xs text-muted-foreground sm:w-auto sm:flex-1">
            {preview.data.sample.join(', ')}
            {preview.data.tenants > preview.data.sample.length ? '…' : ''}
          </span>
        ) : null}
      </div>

      <AudienceDialog
        open={showAudience}
        onOpenChange={setShowAudience}
        segment={debounced}
        commercial={commercial}
        payingOnly={payingOnly}
      />

      {!selection && (
        <div className="flex flex-wrap items-end gap-2">
          {(saved.data ?? []).length > 0 && (
            <div className="space-y-1.5">
              <Label>Segmentos guardados</Label>
              <div className="flex flex-wrap gap-1.5">
                {(saved.data ?? []).map((v) => (
                  <span
                    key={v.id}
                    className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs"
                  >
                    <button
                      type="button"
                      className="hover:underline"
                      onClick={() => {
                        // Un segmento guardado con filtros que ya no valen no se carga a medias.
                        const parsed = AnnouncementSegmentSchema.safeParse(v.filters);
                        if (!parsed.success) {
                          toast.error(
                            'Este segmento guardado ya no es válido; bórralo y créalo de nuevo.',
                          );
                          return;
                        }
                        onChange(parsed.data);
                      }}
                    >
                      {v.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`Borrar el segmento ${v.name}`}
                      className="text-muted-foreground hover:text-destructive"
                      onClick={async () => {
                        if (await confirm({ title: `¿Borrar el segmento «${v.name}»?` })) {
                          deleteSegment.mutate(v.id);
                        }
                      }}
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
          <div className="flex min-w-0 flex-wrap items-end gap-2 sm:ml-auto">
            <Input
              className="h-8 w-44 min-w-0"
              aria-label="Nombre del segmento"
              placeholder="Nombre del segmento"
              value={segmentName}
              onChange={(e) => setSegmentName(e.target.value)}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!segmentName.trim() || saveSegment.isPending}
              onClick={async () => {
                await saveSegment.mutateAsync({
                  name: segmentName.trim(),
                  segment: cleanSegment(value),
                });
                setSegmentName('');
                toast.success('Segmento guardado.');
              }}
            >
              <Save className="mr-1.5 size-3.5" /> Guardar segmento
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
