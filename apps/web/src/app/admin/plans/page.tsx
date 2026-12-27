'use client';

import {
  ADDON_ONLY_FEATURES,
  FEATURE_LABELS,
  OVERRIDE_ONLY_FEATURES,
  offerableFeatures,
  UpsertSubscriptionPlanSchema,
  expandIncludedFeatures,
  type PlanImpactDto,
  type PlanImpactRequestInput,
  type SubscriptionPlanDto,
  type TenantFeature,
  type UpsertSubscriptionPlanFormInput,
} from '@storageos/shared';
import { Ban, CalendarClock, Check, History, Loader2, Pencil, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { PriceChangesDialog } from '@/components/admin/price-changes/price-changes-dialog';
import { PriceHistoryList } from '@/components/admin/price-history-list';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  useAdminAllPlans,
  useCatalogPriceHistory,
  useCreatePlan,
  useDeactivatePlan,
  usePlanPricePreview,
  useRestorePlanDefaults,
  useUpdatePlan,
} from '@/lib/admin/hooks';
import { usePlanImpact } from '@/lib/admin/price-changes';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';

/** El formulario guarda lo escrito tal cual: un campo vacío no es un 0. */
type FormState = {
  slug: string;
  name: string;
  description: string;
  priceMonthly: string;
  priceYearly: string;
  stripePriceId: string;
  stripePriceIdYearly: string;
  maxUnits: string;
  maxFacilities: string;
  maxUsers: string;
  includedUnits: string;
  tenantFeatures: TenantFeature[];
  isActive: boolean;
  isPublic: boolean;
};

type FieldErrors = Partial<Record<keyof FormState, string>>;

const emptyForm: FormState = {
  slug: '',
  name: '',
  description: '',
  priceMonthly: '',
  priceYearly: '0',
  stripePriceId: '',
  stripePriceIdYearly: '',
  maxUnits: '',
  maxFacilities: '',
  maxUsers: '',
  includedUnits: '',
  tenantFeatures: [],
  isActive: true,
  isPublic: true,
};

function toForm(p: SubscriptionPlanDto): FormState {
  return {
    slug: p.slug,
    name: p.name,
    description: p.description ?? '',
    priceMonthly: String(p.priceMonthly),
    priceYearly: String(p.priceYearly),
    stripePriceId: p.stripePriceId ?? '',
    stripePriceIdYearly: p.stripePriceIdYearly ?? '',
    maxUnits: p.maxUnits?.toString() ?? '',
    maxFacilities: p.maxFacilities?.toString() ?? '',
    maxUsers: p.maxUsers?.toString() ?? '',
    includedUnits: p.includedUnits?.toString() ?? '',
    tenantFeatures: p.tenantFeatures,
    isActive: p.isActive,
    isPublic: p.isPublic,
  };
}

/** Un precio escrito con coma o punto; null si está vacío o no es un número ≥ 0. */
function parsePrice(raw: string): number | null {
  const s = raw.trim().replace(',', '.');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

/** Un número entero ≥ 0, vacío (= sin límite) o `undefined` si está mal escrito. */
function parseCount(raw: string): number | null | undefined {
  const s = raw.trim();
  if (s === '') return null;
  return /^\d+$/.test(s) ? Number(s) : undefined;
}

/** Límite «1.000» o «∞». */
const limit = (n: number | null) =>
  n == null ? '∞' : n.toLocaleString('es-ES', { useGrouping: true });

export default function PlansPage() {
  const confirm = useConfirm();
  const canWrite = useIsSuperadmin();
  const plans = useAdminAllPlans();
  const create = useCreatePlan();
  const update = useUpdatePlan();
  const deactivate = useDeactivatePlan();
  const restore = useRestorePlanDefaults();
  const [editing, setEditing] = useState<SubscriptionPlanDto | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [historyOf, setHistoryOf] = useState<SubscriptionPlanDto | null>(null);
  // Llevar el precio del catálogo a los actuales, con fecha y aviso (mejora 5).
  const [priceChangesOf, setPriceChangesOf] = useState<SubscriptionPlanDto | null>(null);
  const monthly = parsePrice(form.priceMonthly);
  const yearly = parsePrice(form.priceYearly);
  const monthlyChanged = !!editing && monthly != null && monthly !== editing.priceMonthly;
  const yearlyChanged = !!editing && yearly != null && yearly !== editing.priceYearly;
  const preview = usePlanPricePreview(
    editing && (monthlyChanged || yearlyChanged) ? editing.id : null,
    { monthly: monthlyChanged ? monthly : null, yearly: yearlyChanged ? yearly : null },
  );
  const saving = create.isPending || update.isPending;
  // Impacto de lo que se cambia (funciones y límites que bajan), antes de guardar.
  const impactInput = useDebounced(editing ? impactRequest(editing, form) : null, 400);
  const impact = usePlanImpact(editing?.id ?? null, impactInput);
  const impactData = impactInput ? impact.data : undefined;
  const hasImpact =
    !!impactData &&
    (impactData.removedFeatures.length > 0 ||
      impactData.addonsIncluded.length > 0 ||
      impactData.overLimits.length > 0);

  function openCreate() {
    setForm(emptyForm);
    setErrors({});
    setEditing(null);
    setCreating(true);
  }
  function openEdit(p: SubscriptionPlanDto) {
    setForm(toForm(p));
    setErrors({});
    setEditing(p);
    setCreating(true);
  }

  /** Valida el formulario campo a campo; null si hay algo mal (con su aviso). */
  function buildInput(): UpsertSubscriptionPlanFormInput | null {
    const next: FieldErrors = {};
    if (!/^[a-z0-9-]{2,64}$/.test(form.slug.trim())) {
      next.slug = 'Solo minúsculas, números y guiones (de 2 a 64).';
    }
    if (form.name.trim().length < 2) next.name = 'Escribe el nombre del plan.';
    if (monthly == null) next.priceMonthly = 'Escribe el precio mensual (0 si es gratis).';
    if (yearly == null) next.priceYearly = 'Escribe el precio anual (0 si no tiene).';
    const counts = {
      maxUnits: parseCount(form.maxUnits),
      maxFacilities: parseCount(form.maxFacilities),
      maxUsers: parseCount(form.maxUsers),
      includedUnits: parseCount(form.includedUnits),
    };
    for (const [key, value] of Object.entries(counts)) {
      if (value === undefined) next[key as keyof FormState] = 'Un número entero o vacío.';
    }
    if (monthly != null && yearly != null && yearly > 0 && yearly < monthly) {
      next.priceYearly = 'El precio anual no puede ser menor que el mensual.';
    }
    if (
      counts.includedUnits != null &&
      counts.maxUnits != null &&
      counts.includedUnits !== undefined &&
      counts.maxUnits !== undefined &&
      counts.includedUnits > counts.maxUnits
    ) {
      next.includedUnits = 'No pueden ser más que el máximo de trasteros.';
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return null;
    const parsed = UpsertSubscriptionPlanSchema.safeParse({
      slug: form.slug.trim(),
      name: form.name.trim(),
      description: form.description.trim() || null,
      priceMonthly: monthly,
      priceYearly: yearly,
      stripePriceId: form.stripePriceId.trim() || null,
      stripePriceIdYearly: form.stripePriceIdYearly.trim() || null,
      currency: 'EUR',
      // Conserva lo que ya tuviera el plan (no se edita aquí).
      features: editing?.features ?? {},
      tenantFeatures: form.tenantFeatures,
      maxUnits: counts.maxUnits,
      maxFacilities: counts.maxFacilities,
      maxUsers: counts.maxUsers,
      includedUnits: counts.includedUnits,
      isActive: form.isActive,
      isPublic: form.isPublic,
    });
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? 'Revisa los datos del plan.');
      return null;
    }
    return parsed.data;
  }

  async function onSubmit() {
    if (saving) return;
    const input = buildInput();
    if (!input) return;
    if (editing && hasImpact) {
      const ok = await confirm({
        title: 'Este cambio afecta a cuentas del plan',
        description: <ImpactSummary impact={impactData!} />,
        confirmLabel: 'Guardar igualmente',
      });
      if (!ok) return;
    }
    try {
      if (editing) {
        const saved = await update.mutateAsync({ id: editing.id, input });
        toast.success('Plan actualizado.');
        // Precio nuevo con cuentas en el plan: ofrecer llevarlo a los actuales.
        if ((monthlyChanged || yearlyChanged) && (editing.tenantCount ?? 0) > 0 && canWrite) {
          const apply = await confirm({
            title: '¿Llevar el precio nuevo también a los actuales?',
            description:
              'Ahora vale para las altas y los cambios de plan. Puedes aplicarlo también a quienes ya están en el plan desde una fecha (al menos 30 días después), con aviso por correo.',
            confirmLabel: 'Elegir fecha y cuentas',
          });
          if (apply) setPriceChangesOf(saved);
        }
      } else {
        await create.mutateAsync(input);
        toast.success('Plan creado.');
      }
      setCreating(false);
    } catch (err) {
      toast.error(
        err instanceof ApiError
          ? err.body.message
          : 'No se ha podido guardar: revisa la conexión y vuelve a intentarlo.',
      );
    }
  }

  async function onDeactivate(p: SubscriptionPlanDto) {
    if (!(await confirm({ title: `¿Desactivar el plan «${p.name}»?`, destructive: true }))) return;
    try {
      await deactivate.mutateAsync(p.id);
      toast.success('Plan desactivado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido desactivar.');
    }
  }

  async function onRestore(p: SubscriptionPlanDto) {
    if (
      !(await confirm({
        title: `¿Restaurar las funciones de serie de «${p.name}»?`,
        description:
          'Vuelve a dejar las funciones premium que trae el plan de serie (precio y límites no cambian). Si pasa a incluir algún extra que sus cuentas pagaban aparte, se les da de baja con aviso.',
      }))
    )
      return;
    try {
      await restore.mutateAsync(p.id);
      toast.success('Funciones de serie restauradas.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se ha podido restaurar.');
    }
  }

  const rows = plans.data ?? [];
  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Planes</h1>
          <p className="text-sm text-muted-foreground">
            Precios, límites y features premium de cada plan de suscripción.
          </p>
        </div>
        {canWrite && <Button onClick={openCreate}>Nuevo plan</Button>}
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Catálogo</CardTitle>
        </CardHeader>
        <CardContent>
          {plans.isLoading ? (
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          ) : plans.isError ? (
            <AdminError onRetry={() => void plans.refetch()} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Plan</TableHead>
                  <TableHead>Slug</TableHead>
                  <TableHead>€/mes</TableHead>
                  <TableHead>€/año</TableHead>
                  <TableHead>Límites (loc/tra/usr)</TableHead>
                  <TableHead>Tenants</TableHead>
                  <TableHead title="Cuota del plan al mes sin IVA, como en Métricas">
                    MRR (sin IVA)
                  </TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="font-medium">{p.name}</TableCell>
                    <TableCell className="font-mono text-xs">{p.slug}</TableCell>
                    <TableCell className="tabular-nums">{formatEur(p.priceMonthly)}</TableCell>
                    <TableCell className="tabular-nums">
                      {p.priceYearly > 0 ? formatEur(p.priceYearly) : '—'}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {limit(p.maxFacilities)} / {limit(p.maxUnits)} / {limit(p.maxUsers)}
                    </TableCell>
                    <TableCell>
                      {p.tenantCount ? (
                        <Link
                          href={`/admin/tenants?plan=${encodeURIComponent(p.slug)}`}
                          className="hover:underline"
                          title={`${p.payingTenants ?? 0} pagan`}
                        >
                          {p.tenantCount}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </TableCell>
                    <TableCell className="tabular-nums">{formatEur(p.mrr ?? 0)}</TableCell>
                    <TableCell className="space-x-1">
                      {p.isActive ? (
                        <Badge variant="outline" className="text-emerald-600">
                          activo
                        </Badge>
                      ) : (
                        <Badge variant="secondary">inactivo</Badge>
                      )}
                      {!p.isPublic && (
                        <Badge variant="outline" title="No sale en la web ni en el autoservicio">
                          oculto
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="space-x-2 whitespace-nowrap text-right">
                      {canWrite && (
                        <Button
                          variant="outline"
                          size="icon"
                          aria-label="Editar"
                          title="Editar"
                          onClick={() => openEdit(p)}
                        >
                          <Pencil className="size-4" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Historial de precios"
                        title="Historial de precios"
                        onClick={() => setHistoryOf(p)}
                      >
                        <History className="size-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Precio a los actuales"
                        title="Precio a los actuales (con fecha y aviso)"
                        onClick={() => setPriceChangesOf(p)}
                      >
                        <CalendarClock className="size-4" />
                      </Button>
                      {canWrite && p.seeded && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Restaurar valores de serie"
                          title="Restaurar valores de serie (funciones)"
                          disabled={restore.isPending}
                          onClick={() => void onRestore(p)}
                        >
                          <RotateCcw className="size-4" />
                        </Button>
                      )}
                      {canWrite && p.isActive && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Desactivar"
                          title={
                            p.tenantCount
                              ? `Tiene ${p.tenantCount} tenants: pásalos antes a otro plan`
                              : 'Desactivar'
                          }
                          disabled={!!p.tenantCount || deactivate.isPending}
                          onClick={() => onDeactivate(p)}
                        >
                          <Ban className="size-4" />
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <FeatureMatrix plans={rows.filter((p) => p.isActive)} />

      <PriceHistoryDialog plan={historyOf} onClose={() => setHistoryOf(null)} />
      <PriceChangesDialog
        kind="plan"
        item={priceChangesOf}
        canWrite={canWrite}
        onClose={() => setPriceChangesOf(null)}
      />

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? 'Editar plan' : 'Nuevo plan'}</DialogTitle>
            <DialogDescription>
              Define precio, límites y las features premium incluidas en el plan.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Slug" error={errors.slug}>
              <Input
                value={form.slug}
                disabled={Boolean(editing)}
                onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
              />
            </Field>
            <Field label="Nombre" error={errors.name}>
              <Input
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              />
            </Field>
            <Field label="Descripción" error={errors.description} wide>
              <Input
                value={form.description}
                placeholder="Una frase para el panel del tenant y la web"
                onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              />
            </Field>
            <Field label="Precio mensual (€)" error={errors.priceMonthly}>
              <Input
                inputMode="decimal"
                value={form.priceMonthly}
                onChange={(e) => setForm((f) => ({ ...f, priceMonthly: e.target.value }))}
              />
            </Field>
            <Field label="Precio anual (€)" error={errors.priceYearly} hint="0 = sin pago anual.">
              <Input
                inputMode="decimal"
                value={form.priceYearly}
                onChange={(e) => setForm((f) => ({ ...f, priceYearly: e.target.value }))}
              />
            </Field>
            {(monthlyChanged || yearlyChanged) && preview.data && (
              <div className="col-span-2 rounded-md border bg-muted/40 p-2 text-xs">
                {preview.data.payingTenants === 0
                  ? 'Ninguna cuenta paga este plan ahora. '
                  : `${preview.data.payingTenants} ${preview.data.payingTenants === 1 ? 'cuenta paga' : 'cuentas pagan'} este plan (${preview.data.monthlyPayers} por meses y ${preview.data.yearlyPayers} por años; MRR ${formatEur(preview.data.currentMrr)} sin IVA). `}
                El precio de cada suscripción va congelado: quien ya está en el plan conserva el
                suyo y el nuevo vale para las altas y los cambios de plan desde que guardes. El MRR
                de hoy no cambia. Al guardar podrás llevarlo también a los actuales con fecha y
                aviso.
              </div>
            )}
            <Field label="Stripe Price ID (mensual)" wide>
              <Input
                value={form.stripePriceId}
                onChange={(e) => setForm((f) => ({ ...f, stripePriceId: e.target.value }))}
                placeholder="price_..."
              />
            </Field>
            <Field
              label="Stripe Price ID (anual)"
              wide
              hint="Al guardar se comprueba en Stripe que cobra lo mismo que el plan (importe, euros y periodicidad)."
            >
              <Input
                value={form.stripePriceIdYearly}
                onChange={(e) => setForm((f) => ({ ...f, stripePriceIdYearly: e.target.value }))}
                placeholder="price_... (opcional, habilita el pago anual)"
              />
            </Field>
            <Field label="Máx. locales (vacío = ∞)" error={errors.maxFacilities}>
              <Input
                inputMode="numeric"
                value={form.maxFacilities}
                onChange={(e) => setForm((f) => ({ ...f, maxFacilities: e.target.value }))}
              />
            </Field>
            <Field label="Máx. trasteros (vacío = ∞)" error={errors.maxUnits}>
              <Input
                inputMode="numeric"
                value={form.maxUnits}
                onChange={(e) => setForm((f) => ({ ...f, maxUnits: e.target.value }))}
              />
            </Field>
            <Field label="Máx. usuarios (vacío = ∞)" error={errors.maxUsers}>
              <Input
                inputMode="numeric"
                value={form.maxUsers}
                onChange={(e) => setForm((f) => ({ ...f, maxUsers: e.target.value }))}
              />
            </Field>
            <Field
              label="Trasteros incluidos en la cuota (plan por trastero)"
              error={errors.includedUnits}
              wide
              hint="Con un número, los trasteros que pasen se cobran al precio del extra «Trasteros de más», contados justo antes de cada cobro por remesa SEPA o Redsys; con Stripe y el pago a mano, cada mañana a las 6:15. La cuota mensual tiene que ser los incluidos por ese precio, y el plan solo se paga por meses."
            >
              <Input
                inputMode="numeric"
                value={form.includedUnits}
                placeholder="Vacío = precio fijo"
                onChange={(e) => setForm((f) => ({ ...f, includedUnits: e.target.value }))}
              />
            </Field>
            <div className="col-span-2 space-y-1.5">
              <Label>Features premium incluidas</Label>
              <div className="grid grid-cols-2 gap-1.5">
                {offerableFeatures(form.tenantFeatures).map((feat) => {
                  const checked = form.tenantFeatures.includes(feat);
                  const note = ADDON_ONLY_FEATURES.includes(feat)
                    ? 'se vende como extra'
                    : OVERRIDE_ONLY_FEATURES.includes(feat)
                      ? 'solo cuenta a cuenta'
                      : null;
                  return (
                    <label key={feat} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            tenantFeatures: e.target.checked
                              ? [...f.tenantFeatures, feat]
                              : f.tenantFeatures.filter((x) => x !== feat),
                          }))
                        }
                      />
                      <span>
                        {FEATURE_LABELS[feat]}
                        {note && (
                          <span className="ml-1 text-xs text-amber-700 dark:text-amber-300">
                            ({note})
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                Los tenants con este plan verán estos módulos.{' '}
                {editing?.seeded
                  ? 'Es un plan de serie: lo que marques aquí manda (los despliegues solo le añaden las funciones nuevas una vez) y necesita al menos una función; «Restaurar valores de serie» vuelve a las del código.'
                  : 'Un plan sin ninguna marcada no incluye funciones premium.'}{' '}
                Las marcadas «se vende como extra» tienen un coste aparte (p. ej. la IA de
                WhatsApp): incluidas en el plan, ese coste lo asume la plataforma.
              </p>
            </div>
            {impactData && (
              <div
                className={`col-span-2 rounded-md border p-2 text-xs ${hasImpact ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-900/10 dark:text-amber-200' : 'bg-muted/40'}`}
              >
                <p className="font-medium">
                  Impacto en{' '}
                  {impactData.tenants === 1 ? 'la cuenta' : `las ${impactData.tenants} cuentas`} del
                  plan
                </p>
                {hasImpact ? (
                  <ImpactSummary impact={impactData} />
                ) : (
                  <p>No afecta a ninguna cuenta: nadie usa lo que quitas ni pasa de los límites.</p>
                )}
              </div>
            )}
            <label className="col-span-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => setForm((f) => ({ ...f, isActive: e.target.checked }))}
              />
              Activo
            </label>
            <label className="col-span-2 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                checked={form.isPublic}
                onChange={(e) => setForm((f) => ({ ...f, isPublic: e.target.checked }))}
              />
              <span>
                Visible en la web y en el autoservicio
                <span className="block text-xs text-muted-foreground">
                  Sale en las tarjetas de precios, se puede elegir al registrarse y contratar desde
                  el panel. Sin marcar, el plan queda oculto: solo lo asignas tú (planes
                  negociados).
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button onClick={() => void onSubmit()} disabled={saving}>
              {saving ? 'Guardando…' : 'Guardar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Lo que se cambia del plan con impacto: funciones (si cambian) y límites que
 * bajan. null si no cambia nada de eso.
 */
function impactRequest(plan: SubscriptionPlanDto, form: FormState): PlanImpactRequestInput | null {
  const req: PlanImpactRequestInput = {};
  const before = [...plan.tenantFeatures].sort().join(',');
  const after = [...form.tenantFeatures].sort().join(',');
  if (before !== after) req.tenantFeatures = form.tenantFeatures;
  for (const key of ['maxUnits', 'maxFacilities', 'maxUsers'] as const) {
    const next = parseCount(form[key]);
    if (next === undefined || next === null) continue;
    const current = plan[key];
    if (current == null || next < current) req[key] = next;
  }
  return Object.keys(req).length > 0 ? req : null;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  const key = JSON.stringify(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- se compara por contenido
  }, [key, ms]);
  return v;
}

function names(list: { name: string }[]): string {
  const shown = list.slice(0, 4).map((t) => t.name);
  return `${shown.join(', ')}${list.length > 4 ? ` y ${list.length - 4} más` : ''}`;
}

/** Qué pasa con las cuentas del plan si se guarda. */
function ImpactSummary({ impact }: { impact: PlanImpactDto }) {
  return (
    <ul className="mt-1 list-disc space-y-1 pl-4 text-left">
      {impact.removedFeatures.map((f) => (
        <li key={f.feature}>
          Quitas «{f.label}» y la{' '}
          {f.tenants.length === 1 ? 'usa una cuenta' : `usan ${f.tenants.length} cuentas`} (
          {names(f.tenants)}): {f.tenants.length === 1 ? 'la perderá' : 'la perderán'}.
        </li>
      ))}
      {impact.removedUnused.length > 0 && (
        <li>Quitas {impact.removedUnused.map((f) => `«${f.label}»`).join(', ')}: nadie la usa.</li>
      )}
      {impact.addonsIncluded.map((a) => (
        <li key={a.addonId}>
          «{a.name}» pasa a ir incluido: se dará de baja (con aviso) a {a.tenants.length}{' '}
          {a.tenants.length === 1 ? 'cuenta que lo paga' : 'cuentas que lo pagan'} (
          {names(a.tenants)}).
        </li>
      ))}
      {impact.overLimits.map((o) => (
        <li key={o.resource}>
          Con {o.limit} {o.label}, {o.tenants.length}{' '}
          {o.tenants.length === 1 ? 'cuenta queda' : 'cuentas quedan'} por encima (
          {o.tenants
            .slice(0, 4)
            .map((t) => `${t.name}: ${t.used}`)
            .join(', ')}
          {o.tenants.length > 4 ? '…' : ''}): no podrán crear más hasta bajar, nada se borra.
        </li>
      ))}
    </ul>
  );
}

function Field({
  label,
  error,
  hint,
  wide,
  children,
}: {
  label: string;
  error?: string | undefined;
  hint?: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`space-y-1 ${wide ? 'col-span-2' : ''}`}>
      <Label>{label}</Label>
      {children}
      {error ? (
        <p className="text-xs text-destructive">{error}</p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

/** Qué funciones premium incluye cada plan activo (con las que traen otras). */
function FeatureMatrix({ plans }: { plans: SubscriptionPlanDto[] }) {
  if (plans.length === 0) return null;
  const byPlan = new Map(
    plans.map((p) => [p.id, new Set(expandIncludedFeatures(p.tenantFeatures))]),
  );
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Funciones por plan</CardTitle>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1 pr-3 font-normal">Función</th>
              {plans.map((p) => (
                <th key={p.id} className="px-2 py-1 text-center font-normal">
                  {p.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {offerableFeatures(plans.flatMap((p) => p.tenantFeatures)).map((f) => (
              <tr key={f} className="border-t">
                <td className="py-1 pr-3">{FEATURE_LABELS[f]}</td>
                {plans.map((p) => (
                  <td key={p.id} className="px-2 py-1 text-center">
                    {byPlan.get(p.id)?.has(f) ? (
                      <Check className="mx-auto size-4 text-emerald-600" aria-label="Incluida" />
                    ) : (
                      <span className="text-muted-foreground" aria-label="No incluida">
                        —
                      </span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-xs text-muted-foreground">
          Las que no marca ningún plan solo se venden como extra. «SEO Avanzado» incluye «SEO
          local».
        </p>
      </CardContent>
    </Card>
  );
}

function PriceHistoryDialog({
  plan,
  onClose,
}: {
  plan: SubscriptionPlanDto | null;
  onClose: () => void;
}) {
  const history = useCatalogPriceHistory('plan', plan?.id ?? null);
  return (
    <Dialog open={!!plan} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Historial de precios · {plan?.name}</DialogTitle>
          <DialogDescription>
            Cada cambio del precio mensual o anual, con su fecha.
          </DialogDescription>
        </DialogHeader>
        <PriceHistoryList loading={history.isLoading} rows={history.data ?? []} withYearly />
      </DialogContent>
    </Dialog>
  );
}
