'use client';

import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { SaasAddonDto, TenantAddonDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { ProposeAddonDialog } from '@/components/admin/propose-addon-dialog';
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
  useRemoveAddon,
  useSetAddonBillingMode,
  useStartAddonTrial,
  useTenantBillingSummary,
  useTenantLimits,
} from '@/lib/admin/hooks';
import { useChargeTenantAddonNow, useUpdateTenantAddon } from '@/lib/admin/tenant-lifecycle-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

const eur = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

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
  const suspend = useAddonSuspension(tenantId, 'suspend');
  const reactivate = useAddonSuspension(tenantId, 'reactivate');
  const setBillingMode = useSetAddonBillingMode(tenantId);
  const [selected, setSelected] = useState<string>('');
  const [editing, setEditing] = useState<TenantAddonDto | null>(null);
  const chargeNow = useChargeTenantAddonNow(tenantId);
  const ask = useConfirm();

  async function doChargeNow(a: TenantAddonDto) {
    const res = await ask({
      title: `Cobrar ${a.name} ahora`,
      description: summary.data?.pricesIncludeVat
        ? `Se registra un cobro de ${eur(a.lineTotal)} (IVA incluido) y su próximo cobro pasa un mes más tarde.`
        : `Se registra un cobro de ${eur(a.lineTotal)} más el IVA y su próximo cobro pasa un mes más tarde.`,
      confirmLabel: 'Registrar el cobro',
    });
    if (!res) return;
    try {
      await chargeNow.mutateAsync({
        assignmentId: a.id,
        provider: 'bank_transfer',
        expectedDue: a.nextChargeAt ?? null,
      });
      toast.success('Cobro registrado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cobrar.');
    }
  }

  async function doSetMode(assignmentId: string, mode: 'manual' | 'stripe') {
    try {
      await setBillingMode.mutateAsync({ assignmentId, mode });
      toast.success(
        mode === 'stripe'
          ? 'El add-on se cobrará por Stripe (sale de la bandeja «Hoy»).'
          : 'El add-on vuelve a cobro manual (bandeja «Hoy»).',
      );
    } catch (err) {
      const code = (err as { body?: { code?: string } })?.body?.code;
      toast.error(
        code === 'tenant_not_on_stripe'
          ? 'El tenant no paga el plan por Stripe; no hay suscripción donde añadir el add-on.'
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
      description: 'Su función se desactiva y deja de cobrarse hasta que lo reactives.',
      destructive: true,
    });
    if (!ok) return;
    try {
      await suspend.mutateAsync(id);
      toast.success('Add-on suspendido. Su funcionalidad queda desactivada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo suspender.');
    }
  }
  async function doReactivate(id: string) {
    try {
      await reactivate.mutateAsync(id);
      toast.success('Add-on reactivado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo reactivar.');
    }
  }

  const assigned = summary.data?.addons ?? [];
  const assignedIds = new Set(assigned.map((a) => a.addonId));
  const planSlug = summary.data?.planSlug ?? null;
  const available = (catalog.data ?? []).filter(
    (a: SaasAddonDto) =>
      a.isActive &&
      !a.isSystem &&
      !assignedIds.has(a.id) &&
      // Solo los que se pueden tener en su plan.
      (a.planSlugs.length === 0 || (!!planSlug && a.planSlugs.includes(planSlug))),
  );

  const selectedAddon = available.find((a) => a.id === selected);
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
      toast.success('Add-on añadido. Si tiene feature, se activó en el tenant.');
      setSelected('');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo añadir.');
    }
  }

  async function doRemove(id: string) {
    const ok = await ask({
      title: '¿Quitar este extra?',
      description: 'Se le quita del todo (y su función, si no la tiene por otra vía).',
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync(id);
      toast.success('Add-on retirado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo retirar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Add-ons facturables</CardTitle>
        <CardDescription>
          Extras recurrentes sobre la suscripción. Asignar uno con feature la activa en el tenant.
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
              <p className="text-sm text-muted-foreground">Sin add-ons contratados.</p>
            ) : (
              <div className="space-y-2">
                {assigned.map((a) => (
                  <div
                    key={a.id}
                    className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm"
                  >
                    <div>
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
                          {a.feature}
                        </Badge>
                      )}
                      {a.isSystem && (
                        <Badge variant="outline" className="ml-2 text-[10px]">
                          Según sus trasteros
                        </Badge>
                      )}
                      {a.suspended && (
                        <Badge className="ml-2 bg-amber-500 text-[10px] text-white hover:bg-amber-500">
                          Suspendido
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
                    <div className="flex items-center gap-2">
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
                      {canEdit && !a.isSystem && (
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
                        !a.suspended &&
                        a.billingMode === 'manual' &&
                        a.nextChargeAt && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={() => void doChargeNow(a)}
                            disabled={chargeNow.isPending}
                          >
                            Cobrar ahora
                          </Button>
                        )}
                      {!canEdit || (a.isSystem && !a.suspended) ? null : a.suspended ? (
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
                      {canEdit && !a.isSystem && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-red-600"
                          aria-label={`Quitar ${a.name}`}
                          onClick={() => doRemove(a.id)}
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
                <span className="text-muted-foreground">Add-ons</span>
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
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <Select value={selected} onValueChange={setSelected}>
                    <SelectTrigger>
                      <SelectValue placeholder="Añadir add-on…" />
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
          ...(onStripe ? {} : { priceMonthly: Math.max(0, Number(price.replace(',', '.')) || 0) }),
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
              : 'Cantidad, precio negociado, nota y fecha del próximo cobro.'}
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
