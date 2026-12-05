'use client';

import {
  FEATURE_LABELS,
  type SaasAddonDto,
  type SaasPaymentProviderValue,
  type TenantAddonDto,
  type TenantFeature,
} from '@storageos/shared';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { ProposeAddonDialog } from '@/components/admin/propose-addon-dialog';
import { SepaTierStatus } from '@/components/billing/sepa-tier-status';
import { useConfirm } from '@/components/confirm-provider';
import { DateSelect } from '@/components/month-year-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAddonSuspension,
  useAdminAddons,
  useAssignAddon,
  useKeepTenantAddon,
  useRemoveAddon,
  useSetAddonBillingMode,
  useStartAddonTrial,
  useTenantBillingSummary,
  useTenantSepaContractPreview,
  useTenantLimits,
} from '@/lib/admin/hooks';
import { useChargeTenantAddonNow, useUpdateTenantAddon } from '@/lib/admin/tenant-lifecycle-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';

const eur = formatEur;

/** Cómo se registra un cobro a mano (como en «Hoy»). */
const PROVIDERS: { value: SaasPaymentProviderValue; label: string }[] = [
  { value: 'bank_transfer', label: 'Transferencia' },
  { value: 'cash', label: 'Efectivo' },
  { value: 'paypal', label: 'PayPal' },
  { value: 'other', label: 'Otro' },
];

const featureLabel = (f: string) => FEATURE_LABELS[f as TenantFeature] ?? f;

export function TenantAddonsCard({
  tenantId,
  tenantName,
}: {
  tenantId: string;
  tenantName: string;
}) {
  const canEdit = useIsSuperadmin();
  const summary = useTenantBillingSummary(tenantId);
  const limits = useTenantLimits(tenantId);
  const catalog = useAdminAddons();
  const assign = useAssignAddon(tenantId);
  const trial = useStartAddonTrial(tenantId);
  const remove = useRemoveAddon(tenantId);
  const keep = useKeepTenantAddon(tenantId);
  const [removing, setRemoving] = useState<TenantAddonDto | null>(null);
  const suspend = useAddonSuspension(tenantId, 'suspend');
  const reactivate = useAddonSuspension(tenantId, 'reactivate');
  const setBillingMode = useSetAddonBillingMode(tenantId);
  const [selected, setSelected] = useState<string>('');
  const [editing, setEditing] = useState<TenantAddonDto | null>(null);
  const chargeNow = useChargeTenantAddonNow(tenantId);
  const ask = useConfirm();
  const [charging, setCharging] = useState<TenantAddonDto | null>(null);
  const [provider, setProvider] = useState<SaasPaymentProviderValue>('bank_transfer');

  async function doChargeNow() {
    const a = charging;
    if (!a) return;
    try {
      await chargeNow.mutateAsync({
        assignmentId: a.id,
        provider,
        expectedDue: a.nextChargeAt ?? null,
      });
      toast.success('Cobro registrado.');
      setCharging(null);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cobrar.');
    }
  }

  async function doSetMode(assignmentId: string, mode: 'manual' | 'stripe') {
    try {
      await setBillingMode.mutateAsync({ assignmentId, mode });
      toast.success(
        mode === 'stripe'
          ? 'El extra se cobrará por Stripe (sale de la bandeja «Hoy»).'
          : 'El extra vuelve a cobro manual (bandeja «Hoy»), desde el fin del periodo ya pagado.',
      );
    } catch (err) {
      const code = (err as { body?: { code?: string } })?.body?.code;
      toast.error(
        code === 'tenant_not_on_stripe'
          ? 'No paga el plan por Stripe: no hay suscripción donde añadir el extra.'
          : code === 'payments_not_configured'
            ? 'Stripe no está configurado todavía.'
            : err instanceof ApiError
              ? err.body.message
              : 'No se pudo cambiar el modo de cobro.',
      );
    }
  }

  async function doSuspend(id: string) {
    const ok = await ask({
      title: '¿Suspender este extra?',
      description:
        'Su función se desactiva y deja de sumar meses hasta que lo reactives. Lo que ya debe se queda anotado.',
      destructive: true,
    });
    if (!ok) return;
    try {
      await suspend.mutateAsync(id);
      toast.success('Extra suspendido. Su función queda desactivada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo suspender.');
    }
  }
  async function doReactivate(id: string) {
    try {
      await reactivate.mutateAsync(id);
      toast.success('Extra reactivado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo reactivar.');
    }
  }

  const assigned = summary.data?.addons ?? [];
  const assignedIds = new Set(assigned.map((a) => a.addonId));
  const planSlug = summary.data?.planSlug ?? null;
  const included = new Set(summary.data?.includedFeatures ?? []);
  const available = (catalog.data ?? []).filter(
    (a: SaasAddonDto) =>
      a.isActive &&
      !a.isSystem &&
      !assignedIds.has(a.id) &&
      // Lo que ya incluye su plan (o trae consigo otro extra suyo) no se cobra aparte.
      !(a.feature && included.has(a.feature)) &&
      // Las consultas de IA solo sirven con el asistente o con SEO Avanzado.
      !(
        (a.grantsAiQueries ?? 0) > 0 &&
        !included.has('ai_assistant') &&
        !included.has('seo_advanced') &&
        !assigned.some(
          (x) => !x.suspended && (x.feature === 'ai_assistant' || x.feature === 'seo_advanced'),
        )
      ) &&
      // Solo los que se pueden tener en su plan.
      (a.planSlugs.length === 0 || (!!planSlug && a.planSlugs.includes(planSlug))),
  );

  const selectedAddon = available.find((a) => a.id === selected);
  const sepaPreview = useTenantSepaContractPreview(tenantId, selectedAddon?.slug === 'addon-sepa');
  const [proposeOpen, setProposeOpen] = useState(false);

  async function doTrial(days: number) {
    if (!selected) return;
    try {
      const res = await trial.mutateAsync({ addonId: selected, days });
      toast.success(
        `Prueba activada hasta el ${new Date(res.expiresAt).toLocaleDateString('es-ES')}.`,
      );
      setSelected('');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo activar la prueba.');
    }
  }

  async function doAssign() {
    if (!selected) return;
    try {
      await assign.mutateAsync({ addonId: selected, quantity: 1 });
      toast.success('Extra añadido. Si activa una función, ya la tiene.');
      setSelected('');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo añadir.');
    }
  }

  async function doRemove(a: TenantAddonDto) {
    // Cancelado con deuda: quitarlo del todo es condonarla.
    if (a.cancelled) {
      const ok = await ask({
        title: `¿Condonar lo que debe de ${a.name}?`,
        description: `Debe ${eur(a.pendingAmount ?? 0)}. Si lo condonas, se quita y no se le cobra.`,
        confirmLabel: 'Condonar y quitar',
        destructive: true,
      });
      if (!ok) return;
      return doRemoveCall(a.id, true);
    }
    // Elegir: al final del mes pagado (como el tenant) o quitarlo ya.
    setRemoving(a);
  }

  async function doRemoveCall(assignmentId: string, forgiveDebt: boolean, atPeriodEnd = false) {
    try {
      const res = await remove.mutateAsync({ assignmentId, forgiveDebt, atPeriodEnd });
      const until = res.addons.find((x) => x.id === assignmentId)?.cancelAt;
      toast.success(
        forgiveDebt
          ? 'Deuda condonada y extra quitado.'
          : until
            ? `Se da de baja el ${formatDate(until)}.`
            : 'Extra quitado.',
      );
      setRemoving(null);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
    }
  }

  async function doKeep(a: TenantAddonDto) {
    try {
      await keep.mutateAsync(a.id);
      toast.success(`${a.name} sigue: se ha anulado la baja.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo anular la baja.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Extras</CardTitle>
        <CardDescription>
          Extras recurrentes sobre la suscripción. Si activan una función, la tiene al asignarlos.
          {summary.data
            ? summary.data.pricesIncludeVat
              ? ' Precios con IVA incluido.'
              : ' Precios sin IVA.'
            : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {summary.isError ? (
          <AdminError onRetry={() => void summary.refetch()} />
        ) : summary.isLoading ? (
          <Loader2 className="mx-auto size-5 animate-spin text-muted-foreground" />
        ) : (
          <>
            {assigned.length === 0 ? (
              <p className="text-sm text-muted-foreground">Sin extras contratados.</p>
            ) : (
              <div className="space-y-2">
                {assigned.map((a) => (
                  <div
                    key={a.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm"
                  >
                    <div className="min-w-0">
                      <span
                        className={
                          a.suspended ? 'font-medium line-through opacity-60' : 'font-medium'
                        }
                      >
                        {a.name}
                      </span>
                      {a.quantity > 1 && (
                        <span className="ml-1 text-muted-foreground">×{a.quantity}</span>
                      )}
                      {a.feature && (
                        <Badge variant="secondary" className="ml-2 text-[10px]">
                          {featureLabel(a.feature)}
                        </Badge>
                      )}
                      {a.isSystem && (
                        <Badge variant="outline" className="ml-2 text-[10px]">
                          Según sus trasteros
                        </Badge>
                      )}
                      {a.suspended && (
                        <Badge className="ml-2 bg-amber-500 text-[10px] text-white hover:bg-amber-500">
                          {a.cancelled ? 'Cancelado' : 'Suspendido'}
                        </Badge>
                      )}
                      {(a.pendingAmount ?? 0) > 0 && (
                        <Badge
                          variant="outline"
                          className="ml-2 border-red-300 text-[10px] text-red-600 dark:text-red-400"
                        >
                          Debe {eur(a.pendingAmount ?? 0)}
                        </Badge>
                      )}
                      {a.cancelAt && !a.cancelled && (
                        <Badge
                          variant="outline"
                          className="ml-2 border-amber-300 text-[10px] text-amber-700 dark:text-amber-300"
                        >
                          Baja el {formatDate(a.cancelAt)}
                        </Badge>
                      )}
                      {!a.suspended && (
                        <Badge
                          variant="outline"
                          className={`ml-2 text-[10px] ${
                            a.billingMode === 'stripe'
                              ? 'border-violet-400 text-violet-600 dark:text-violet-400'
                              : 'text-muted-foreground'
                          }`}
                        >
                          {a.billingMode === 'stripe' ? 'Cobro Stripe' : 'Cobro manual'}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-1 sm:gap-2">
                      <span
                        className={
                          a.suspended ? 'text-muted-foreground line-through' : 'font-semibold'
                        }
                      >
                        {eur(a.lineTotal)}/mes
                      </span>
                      {canEdit &&
                        !a.isSystem &&
                        !a.suspended &&
                        !a.cancelAt &&
                        (a.billingMode === 'stripe' ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => doSetMode(a.id, 'manual')}
                            disabled={setBillingMode.isPending}
                          >
                            Volver a manual
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-violet-600 hover:text-violet-700"
                            onClick={() => doSetMode(a.id, 'stripe')}
                            disabled={setBillingMode.isPending}
                          >
                            Cobrar por Stripe
                          </Button>
                        ))}
                      {canEdit && !a.isSystem && !a.cancelled && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => setEditing(a)}
                        >
                          Editar
                        </Button>
                      )}
                      {canEdit &&
                        !a.isSystem &&
                        a.billingMode === 'manual' &&
                        a.nextChargeAt &&
                        // Con la baja programada solo se cobra lo que debe de antes.
                        (!a.cancelAt || (a.pendingAmount ?? 0) > 0) &&
                        (!a.suspended || (a.pendingAmount ?? 0) > 0) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => {
                              setProvider('bank_transfer');
                              setCharging(a);
                            }}
                            disabled={chargeNow.isPending}
                          >
                            {a.suspended ? 'Cobrar lo que debe' : 'Cobrar ahora'}
                          </Button>
                        )}
                      {!canEdit ||
                      a.cancelled ||
                      (a.isSystem && !a.suspended) ? null : a.suspended ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => doReactivate(a.id)}
                          disabled={reactivate.isPending}
                        >
                          Reactivar
                        </Button>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-amber-600 hover:text-amber-700"
                          onClick={() => doSuspend(a.id)}
                          disabled={suspend.isPending}
                        >
                          Suspender
                        </Button>
                      )}
                      {canEdit && !a.isSystem && a.cancelAt && !a.cancelled && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => void doKeep(a)}
                          disabled={keep.isPending}
                        >
                          Mantener
                        </Button>
                      )}
                      {canEdit && !a.isSystem && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-red-600"
                          aria-label={a.cancelled ? `Condonar ${a.name}` : `Quitar ${a.name}`}
                          title={a.cancelled ? 'Condonar la deuda y quitarlo' : 'Quitar'}
                          onClick={() => void doRemove(a)}
                          disabled={remove.isPending}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Total efectivo */}
            <div className="rounded-md bg-muted/50 p-3 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Plan {summary.data?.planName ?? ''}</span>
                <span>{eur(summary.data?.planMonthly ?? 0)}/mes</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Extras</span>
                <span>{eur(summary.data?.addonsMonthly ?? 0)}/mes</span>
              </div>
              <div className="mt-1 flex justify-between border-t pt-1 font-semibold">
                <span>Total efectivo</span>
                <span>{eur(summary.data?.effectiveMonthly ?? 0)}/mes</span>
              </div>
              {summary.data && !summary.data.pricesIncludeVat && (
                <div className="flex justify-between text-muted-foreground">
                  <span>Se cobra (con IVA)</span>
                  <span>{eur(summary.data.effectiveMonthlyToCharge)}/mes</span>
                </div>
              )}
            </div>

            {/* Domiciliación SEPA por tramos de clientes domiciliados. */}
            {summary.data?.sepaMandates && (
              <SepaTierStatus status={summary.data.sepaMandates} admin />
            )}

            {/* Uso vs límite (plan + add-ons de capacidad) */}
            {limits.data && (
              <div className="flex flex-wrap gap-2 text-xs">
                {(
                  [
                    ['Trasteros', limits.data.units],
                    ['Locales', limits.data.facilities],
                    ['Usuarios', limits.data.users],
                  ] as const
                ).map(([label, l]) => {
                  const atLimit = l.limit !== null && l.used >= l.limit;
                  return (
                    <span
                      key={label}
                      className={`rounded-md border px-2 py-1 ${atLimit ? 'border-amber-400 text-amber-600 dark:text-amber-400' : ''}`}
                    >
                      {label}: {l.used}
                      {l.limit === null ? ' / ∞' : ` / ${l.limit}`}
                    </span>
                  );
                })}
              </div>
            )}

            {/* Añadir */}
            {available.length > 0 && (
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[12rem] flex-1">
                  <Select value={selected} onValueChange={setSelected}>
                    <SelectTrigger>
                      <SelectValue placeholder="Añadir un extra…" />
                    </SelectTrigger>
                    <SelectContent>
                      {available.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name} · {eur(a.priceMonthly)}/mes
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button onClick={doAssign} disabled={!selected || assign.isPending || !canEdit}>
                  <Plus className="mr-1 size-4" /> Añadir
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setProposeOpen(true)}
                  disabled={!selectedAddon || !canEdit}
                >
                  Proponer
                </Button>
                {selectedAddon?.feature && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="outline" disabled={trial.isPending || !canEdit}>
                        Prueba gratis
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {[7, 14, 30].map((d) => (
                        <DropdownMenuItem key={d} onSelect={() => void doTrial(d)}>
                          {d} días
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            )}
            {selectedAddon?.slug === 'addon-sepa' && sepaPreview.data && (
              <p className="rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">
                Ahora: {sepaPreview.data.summary} → pagaría {sepaPreview.data.priceText}
                {sepaPreview.data.applies ? '' : ' (cuenta exenta o negocio propio: sin tramos)'}.
                <br />
                {sepaPreview.data.note}
              </p>
            )}
            {selectedAddon?.feature && (
              <p className="text-xs text-muted-foreground">
                La prueba gratis activa la función sin cobrar; al terminar se desactiva sola y se le
                avisa para que la contrate.
              </p>
            )}
          </>
        )}
      </CardContent>
      <ProposeAddonDialog
        tenantId={tenantId}
        tenantName={tenantName}
        addon={
          selectedAddon
            ? {
                id: selectedAddon.id,
                name: selectedAddon.name,
                priceMonthly: selectedAddon.priceMonthly,
              }
            : null
        }
        canTrial={!!selectedAddon?.feature}
        open={proposeOpen}
        onOpenChange={(v) => {
          setProposeOpen(v);
          if (!v) setSelected('');
        }}
      />
      <Dialog open={charging !== null} onOpenChange={(o) => !o && setCharging(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Cobrar {charging?.name}</DialogTitle>
            <DialogDescription>
              {charging?.suspended
                ? `Se registra un mes de lo que debe (${eur(charging.lineTotal)}${
                    summary.data?.pricesIncludeVat ? ', IVA incluido' : ' más el IVA'
                  }). Al saldarlo todo se reactiva${charging.cancelled ? ' (o se quita, si estaba cancelado)' : ''}.`
                : `Se registra un cobro de ${eur(charging?.lineTotal ?? 0)}${
                    summary.data?.pricesIncludeVat ? ' (IVA incluido)' : ' más el IVA'
                  } y su próximo cobro pasa un mes más tarde.`}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label>Cómo lo ha pagado</Label>
            <Select
              value={provider}
              onValueChange={(v) => setProvider(v as SaasPaymentProviderValue)}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVIDERS.map((p) => (
                  <SelectItem key={p.value} value={p.value}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCharging(null)}>
              Cancelar
            </Button>
            <Button onClick={() => void doChargeNow()} disabled={chargeNow.isPending}>
              Registrar el cobro
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Quitar {removing?.name}</DialogTitle>
            <DialogDescription>
              {(removing?.pendingAmount ?? 0) > 0
                ? `Debe ${eur(removing?.pendingAmount ?? 0)} de este extra: no se borra al quitarlo (queda «Cancelado» hasta que se cobre o lo condones).`
                : 'Lo que ya está pagado no se devuelve.'}{' '}
              Al final del mes pagado sigue activo hasta entonces y no se le cobra nada más (como
              cuando lo cancela el cliente). «Quitar ya» le quita la función hoy.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-row">
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Cancelar
            </Button>
            <Button
              variant="outline"
              className="text-red-600 hover:text-red-700"
              onClick={() => removing && void doRemoveCall(removing.id, false)}
              disabled={remove.isPending}
            >
              Quitar ya
            </Button>
            {!removing?.cancelAt && (
              <Button
                onClick={() => removing && void doRemoveCall(removing.id, false, true)}
                disabled={remove.isPending}
              >
                Al final del mes pagado
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <EditAddonDialog tenantId={tenantId} addon={editing} onClose={() => setEditing(null)} />
    </Card>
  );
}

function EditAddonDialog({
  tenantId,
  addon,
  onClose,
}: {
  tenantId: string;
  addon: TenantAddonDto | null;
  onClose: () => void;
}) {
  const update = useUpdateTenantAddon(tenantId);
  const [quantity, setQuantity] = useState('1');
  const [price, setPrice] = useState('0');
  const [notes, setNotes] = useState('');
  const [next, setNext] = useState('');
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  if (addon && loadedFor !== addon.id) {
    setLoadedFor(addon.id);
    setQuantity(String(addon.quantity));
    setPrice(String(addon.priceMonthly));
    setNotes(addon.notes ?? '');
    setNext(addon.nextChargeAt ? addon.nextChargeAt.slice(0, 10) : '');
  }
  const onStripe = addon?.billingMode === 'stripe';

  async function save() {
    if (!addon) return;
    try {
      await update.mutateAsync({
        assignmentId: addon.id,
        input: {
          quantity: Math.max(1, Number(quantity) || 1),
          // El precio solo si se ha cambiado: con otra cantidad, el tramo lo pone el servidor.
          ...(onStripe || Number(price.replace(',', '.')) === addon.priceMonthly
            ? {}
            : { priceMonthly: Math.max(0, Number(price.replace(',', '.')) || 0) }),
          notes: notes.trim() || null,
          ...(onStripe ? {} : { nextChargeAt: next || null }),
        },
      });
      toast.success('Extra actualizado.');
      setLoadedFor(null);
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Dialog
      open={addon !== null}
      onOpenChange={(o) => {
        if (!o) {
          setLoadedFor(null);
          onClose();
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Editar {addon?.name}</DialogTitle>
          <DialogDescription>
            {onStripe
              ? 'Se cobra por Stripe: la cantidad se cambia también allí; el precio y la fecha los lleva Stripe.'
              : 'Cantidad, precio negociado, nota y fecha del próximo cobro. Con otra cantidad, el precio lo pone su tramo (salvo un precio pactado).'}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="addon-qty">Cantidad</Label>
            <Input
              id="addon-qty"
              type="number"
              min={1}
              max={999}
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="addon-price">Precio al mes</Label>
            <Input
              id="addon-price"
              inputMode="decimal"
              disabled={onStripe}
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label>Próximo cobro</Label>
            {onStripe ? (
              <p className="text-xs text-muted-foreground">Lo pone Stripe.</p>
            ) : (
              <DateSelect around value={next || undefined} onChange={(v) => setNext(v ?? '')} />
            )}
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="addon-notes">Nota</Label>
            <Input
              id="addon-notes"
              maxLength={500}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => void save()} disabled={update.isPending}>
            Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
