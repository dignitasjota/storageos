'use client';

import {
  COUPON_STATUS_LABELS,
  couponRedemptionSourceLabel,
  couponStatusOf,
  duplicateCouponCode,
  filterCoupons,
  saasPaymentViaLabel,
  type CouponStatus,
  type PlatformCouponDto,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Copy, Download, Loader2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { AdminError } from '@/components/admin/admin-error';
import { madridIso } from '@/components/admin/sales/appointments';
import { useConfirm } from '@/components/confirm-provider';
import { OptionalDateSelect } from '@/components/optional-date-select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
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
import { adminApiFetch } from '@/lib/admin/api';
import {
  useAdminAllPlans,
  useAdminCoupons,
  useCouponRedemptions,
  useCouponTenants,
  useCreateCoupon,
  useDeleteCoupon,
  useResyncCouponStripe,
  useUpdateCoupon,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { downloadCsv } from '@/lib/csv';

type DiscountType = 'percentage' | 'fixed';

const TZ = 'Europe/Madrid';
const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('es-ES', { timeZone: TZ }) : 'Nunca';

/** El día (AAAA-MM-DD) en hora de España de un instante (antes se tomaba en UTC). */
function madridDay(iso: string | null): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(iso));
}

const eur = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });

const STATUS_TONE: Record<CouponStatus, 'ok' | 'off'> = {
  active: 'ok',
  inactive: 'off',
  expired: 'off',
  exhausted: 'off',
  scheduled: 'off',
};

/** Estado real del cupón: activo, inactivo, caducado, agotado o aún no vale. */
function statusLabel(c: PlatformCouponDto): { label: string; tone: 'ok' | 'off' } {
  const st = couponStatusOf(c);
  return {
    label: st === 'scheduled' ? `Desde el ${fmtDate(c.validFrom)}` : COUPON_STATUS_LABELS[st],
    tone: STATUS_TONE[st],
  };
}

function discountLabel(c: Pick<PlatformCouponDto, 'discountType' | 'discountValue'>): string {
  return c.discountType === 'percentage'
    ? `${c.discountValue}%`
    : c.discountValue.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
}

/** Resumen de las condiciones de un cupón. */
function conditionsLabel(c: PlatformCouponDto, planNames: Map<string, string>): string {
  const parts: string[] = [];
  if (c.planIds.length > 0) {
    parts.push(`Solo ${c.planIds.map((id) => planNames.get(id) ?? 'plan').join(', ')}`);
  }
  if (c.durationMonths)
    parts.push(c.durationMonths === 1 ? 'El primer mes' : `Los ${c.durationMonths} primeros meses`);
  else if (c.oncePerTenant) parts.push('Un mes');
  else parts.push('Para siempre');
  if (c.oncePerTenant) parts.push('Un canje por tenant');
  if (c.validFrom) parts.push(`Desde ${fmtDate(c.validFrom)}`);
  if (c.salesAllowed) parts.push('Para comerciales');
  return parts.join(' · ') || '—';
}

/** «2 de 3 siguen pagando» o lo que haya. */
function resultsLabel(c: PlatformCouponDto): string {
  const r = c.results;
  if (r.tenants === 0) return '—';
  const parts = [`${r.captured} ${r.captured === 1 ? 'captado' : 'captados'}`];
  if (r.ended > 0) parts.push(`${r.stillPaying} de ${r.ended} siguen pagando al acabar`);
  return parts.join(' · ');
}

const MODE_LABEL: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'Domiciliación',
  redsys: 'Tarjeta guardada',
  manual: 'Pago a mano',
};

type StatusFilter = CouponStatus | 'all';
type TypeFilter = 'percentage' | 'fixed' | 'all';

export default function AdminCouponsPage() {
  const coupons = useAdminCoupons();
  const plans = useAdminAllPlans();
  const remove = useDeleteCoupon();
  const ask = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<PlatformCouponDto | null>(null);
  const [copyOf, setCopyOf] = useState<PlatformCouponDto | null>(null);
  const [usesOf, setUsesOf] = useState<PlatformCouponDto | null>(null);
  const [tenantsOf, setTenantsOf] = useState<PlatformCouponDto | null>(null);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [type, setType] = useState<TypeFilter>('all');
  const [salesOnly, setSalesOnly] = useState(false);
  const [assignedOnly, setAssignedOnly] = useState(false);
  const planNames = new Map((plans.data ?? []).map((p) => [p.id, p.name]));

  async function onDelete(c: PlatformCouponDto) {
    const ok = await ask({
      title: `¿Borrar el cupón ${c.code}?`,
      description: 'No se ha usado nunca. Se borra también en Stripe.',
      confirmLabel: 'Borrar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync(c.id);
      toast.success('Cupón borrado.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo borrar.');
    }
  }

  if (coupons.isError) {
    return <AdminError onRetry={() => void coupons.refetch()} />;
  }
  if (coupons.isLoading) {
    return (
      <div className="flex h-[40vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const all = coupons.data ?? [];
  const rows = filterCoupons(all, { search, status, type, salesOnly, assignedOnly });
  const filtered = rows.length !== all.length;

  function exportCsv() {
    downloadCsv(`cupones-${new Date().toISOString().slice(0, 10)}.csv`, [
      [
        'Código',
        'Descuento',
        'Condiciones',
        'Caduca',
        'Estado',
        'Canjes',
        'Usos máximos',
        'Lo tienen ahora',
        'Captados',
        'Descuento concedido (€)',
        'Acabados',
        'Siguen pagando al acabar',
        '% que siguen',
      ],
      ...rows.map((c) => [
        c.code,
        discountLabel(c),
        conditionsLabel(c, planNames),
        c.validUntil ? fmtDate(c.validUntil) : '',
        statusLabel(c).label,
        c.usedCount,
        c.maxUses ?? '',
        c.assignedTenants,
        c.results.captured,
        c.results.discountTotal,
        c.results.ended,
        c.results.stillPaying,
        c.results.retentionPct ?? '',
      ]),
    ]);
  }

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Cupones de plataforma</h1>
          <p className="text-sm text-muted-foreground">
            Un cupón se asigna a la suscripción del tenant y descuenta la cuota de su plan (nunca
            los extras) durante los meses que diga, se cobre como se cobre: tarjeta, domiciliación o
            a mano.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={exportCsv} disabled={rows.length === 0}>
            <Download className="mr-1.5 size-4" />
            CSV
          </Button>
          <Button
            disabled={!isSuperadmin}
            title={isSuperadmin ? undefined : 'Solo el rol superadmin crea cupones'}
            onClick={() => {
              setEditing(null);
              setCopyOf(null);
              setDialogOpen(true);
            }}
          >
            Nuevo cupón
          </Button>
        </div>
      </div>

      {all.length > 0 && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full space-y-1 sm:w-56">
            <Label htmlFor="coupon-search" className="text-xs text-muted-foreground">
              Buscar
            </Label>
            <Input
              id="coupon-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Código"
            />
          </div>
          <div className="w-[calc(50%-0.375rem)] space-y-1 sm:w-40">
            <Label htmlFor="coupon-status" className="text-xs text-muted-foreground">
              Estado
            </Label>
            <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
              <SelectTrigger id="coupon-status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                {(Object.keys(COUPON_STATUS_LABELS) as CouponStatus[]).map((k) => (
                  <SelectItem key={k} value={k}>
                    {COUPON_STATUS_LABELS[k]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="w-[calc(50%-0.375rem)] space-y-1 sm:w-40">
            <Label htmlFor="coupon-type-filter" className="text-xs text-muted-foreground">
              Tipo
            </Label>
            <Select value={type} onValueChange={(v) => setType(v as TypeFilter)}>
              <SelectTrigger id="coupon-type-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos</SelectItem>
                <SelectItem value="percentage">Porcentaje</SelectItem>
                <SelectItem value="fixed">Importe fijo</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={salesOnly}
              onChange={(e) => setSalesOnly(e.target.checked)}
            />
            Para comerciales
          </label>
          <label className="flex h-9 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={assignedOnly}
              onChange={(e) => setAssignedOnly(e.target.checked)}
            />
            Con tenants que lo tienen
          </label>
          {filtered && (
            <span className="h-9 text-xs leading-9 text-muted-foreground">
              {rows.length} de {all.length}
            </span>
          )}
        </div>
      )}

      {all.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No hay cupones. Crea uno para ofrecer un descuento en el cobro de la suscripción.
          </CardContent>
        </Card>
      ) : rows.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Ningún cupón cumple los filtros.
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="p-2">Código</th>
                <th className="p-2">Descuento</th>
                <th className="p-2">Condiciones</th>
                <th className="p-2">Caduca</th>
                <th className="p-2" title="Tenants que lo han canjeado / máximo">
                  Canjes
                </th>
                <th className="p-2" title="Tenants que lo tienen asignado ahora">
                  Tenants que lo tienen
                </th>
                <th className="p-2" title="Captados, descuento concedido y si siguen pagando">
                  Resultado
                </th>
                <th className="p-2">Estado</th>
                <th className="p-2 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} className="border-t">
                  <td className="p-2 font-mono font-medium">{c.code}</td>
                  <td className="p-2">{discountLabel(c)}</td>
                  <td className="p-2 text-xs text-muted-foreground">
                    {conditionsLabel(c, planNames)}
                  </td>
                  <td className="p-2 whitespace-nowrap">{fmtDate(c.validUntil)}</td>
                  <td className="p-2 whitespace-nowrap">
                    {c.usedCount}
                    {c.maxUses != null ? ` / ${c.maxUses}` : ' / ∞'}
                  </td>
                  <td className="p-2 whitespace-nowrap">
                    {c.assignedTenants > 0 ? (
                      <button
                        type="button"
                        className="font-medium text-primary hover:underline"
                        onClick={() => setTenantsOf(c)}
                      >
                        {c.assignedTenants} {c.assignedTenants === 1 ? 'tenant' : 'tenants'}
                      </button>
                    ) : (
                      <span className="text-muted-foreground">Ninguno</span>
                    )}
                  </td>
                  <td className="p-2 text-xs">
                    <span className="block">{resultsLabel(c)}</span>
                    {c.results.discountTotal > 0 && (
                      <span className="block text-muted-foreground">
                        {eur(c.results.discountTotal)} descontados
                      </span>
                    )}
                  </td>
                  <td className="space-x-1 p-2 whitespace-nowrap">
                    {(() => {
                      const st = statusLabel(c);
                      return (
                        <Badge variant={st.tone === 'ok' ? 'secondary' : 'outline'}>
                          {st.label}
                        </Badge>
                      );
                    })()}
                    <Badge
                      variant="outline"
                      className={c.stripeReady ? 'text-violet-600 dark:text-violet-400' : ''}
                      title={
                        c.stripeReady
                          ? 'Se puede usar al pagar con tarjeta'
                          : 'Al pagar con tarjeta por Stripe no se puede usar (Stripe sin configurar o no se pudo crear). Por domiciliación, Redsys o a mano, sí.'
                      }
                    >
                      {c.stripeReady ? 'Stripe ✓' : 'Sin Stripe'}
                    </Badge>
                  </td>
                  <td className="space-x-1 p-2 text-right whitespace-nowrap">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={() => setUsesOf(c)}
                    >
                      Usos
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="size-7"
                      disabled={!isSuperadmin}
                      aria-label={`Duplicar el cupón ${c.code}`}
                      title={
                        isSuperadmin
                          ? 'Duplicar (crea otro con las mismas condiciones)'
                          : 'Solo el rol superadmin crea cupones'
                      }
                      onClick={() => {
                        setEditing(null);
                        setCopyOf(c);
                        setDialogOpen(true);
                      }}
                    >
                      <Copy className="size-4" />
                    </Button>
                    {c.usedCount === 0 && c.assignedTenants === 0 && isSuperadmin && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        aria-label={`Borrar el cupón ${c.code}`}
                        title="Borrar (no se ha usado)"
                        onClick={() => void onDelete(c)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={!isSuperadmin}
                      title={isSuperadmin ? undefined : 'Solo el rol superadmin edita cupones'}
                      onClick={() => {
                        setCopyOf(null);
                        setEditing(c);
                        setDialogOpen(true);
                      }}
                    >
                      Editar
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <CouponDialog
        open={dialogOpen}
        coupon={editing}
        copyOf={copyOf}
        takenCodes={all.map((c) => c.code)}
        onClose={() => setDialogOpen(false)}
      />
      <UsesDialog coupon={usesOf} onClose={() => setUsesOf(null)} />
      <TenantsDialog coupon={tenantsOf} onClose={() => setTenantsOf(null)} />
    </div>
  );
}

/** Canjes del cupón (cómo se canjeó) y los cobros que lo llevaron (con su vía). */
function UsesDialog({
  coupon,
  onClose,
}: {
  coupon: PlatformCouponDto | null;
  onClose: () => void;
}) {
  const uses = useCouponRedemptions(coupon?.id ?? null);
  const d = uses.data;
  function exportCsv() {
    if (!d || !coupon) return;
    downloadCsv(`cupon-${coupon.code}-usos.csv`, [
      ['Tipo', 'Tenant', 'Fecha', 'Vía / origen', 'Importe cobrado (€)', 'Descuento (€)', 'Estado'],
      ...d.items.map((u) => [
        'Canje',
        u.tenantName,
        fmtDate(u.createdAt),
        couponRedemptionSourceLabel(u.source),
        '',
        u.discount ?? 0,
        '',
      ]),
      ...d.payments.map((p) => [
        'Cobro',
        p.tenantName,
        p.paidAt ? fmtDate(p.paidAt) : '',
        saasPaymentViaLabel(p.provider),
        p.amount,
        p.discount,
        p.reversed ? 'Anulado o devuelto' : 'Cobrado',
      ]),
    ]);
  }
  return (
    <Dialog open={!!coupon} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="pr-6">Usos del cupón {coupon?.code}</DialogTitle>
          {d && (
            <DialogDescription>
              {d.tenants} {d.tenants === 1 ? 'tenant lo ha' : 'tenants lo han'} canjeado ·{' '}
              {eur(d.totalDiscount)} descontados en sus cobros
            </DialogDescription>
          )}
        </DialogHeader>
        {uses.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : uses.isError ? (
          <AdminError onRetry={() => void uses.refetch()} />
        ) : !d || d.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Aún no lo ha canjeado nadie.</p>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="Captados" value={String(d.results.captured)} />
              <Stat label="Descuento concedido" value={eur(d.results.discountTotal)} />
              <Stat
                label="Ya sin descuento"
                value={String(d.results.ended)}
                hint="Se les acabaron los meses o se les quitó"
              />
              <Stat
                label="Siguen pagando"
                value={
                  d.results.ended > 0
                    ? `${d.results.stillPaying} (${d.results.retentionPct} %)`
                    : '—'
                }
                hint="De los que ya no tienen el descuento"
              />
            </div>
            <section>
              <h3 className="mb-1 text-sm font-medium">Canjes</h3>
              <ul className="max-h-60 divide-y overflow-y-auto text-sm">
                {d.items.map((u) => (
                  <li key={u.id} className="flex flex-wrap justify-between gap-2 py-2">
                    <span>
                      <a href={`/admin/tenants/${u.tenantId}`} className="hover:underline">
                        {u.tenantName}
                      </a>
                      <span className="ml-2 text-xs text-muted-foreground">
                        {couponRedemptionSourceLabel(u.source)}
                      </span>
                    </span>
                    <span className="text-right text-xs text-muted-foreground">
                      {u.discount != null && u.discount > 0 && (
                        <span className="mr-2 font-medium text-foreground">−{eur(u.discount)}</span>
                      )}
                      {fmtDate(u.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
            <section>
              <h3 className="mb-1 text-sm font-medium">Cobros con el cupón</h3>
              {d.payments.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Aún no se ha cobrado ninguna cuota con él.
                </p>
              ) : (
                <ul className="max-h-60 divide-y overflow-y-auto text-sm">
                  {d.payments.map((p) => (
                    <li key={p.id} className="flex flex-wrap justify-between gap-2 py-2">
                      <span>
                        <a
                          href={`/admin/tenants/${p.tenantId}?tab=payments`}
                          className="hover:underline"
                          title="Ver el pago en su ficha"
                        >
                          {p.tenantName}
                        </a>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {saasPaymentViaLabel(p.provider)}
                          {p.paidAt ? ` · ${fmtDate(p.paidAt)}` : ''}
                        </span>
                      </span>
                      <span
                        className={`text-right text-xs tabular-nums ${p.reversed ? 'text-muted-foreground line-through' : ''}`}
                      >
                        {eur(p.amount)}
                        {p.discount > 0 && (
                          <span className="ml-2 text-muted-foreground">(−{eur(p.discount)})</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}
        {d && d.items.length > 0 && (
          <DialogFooter>
            <Button variant="outline" onClick={exportCsv}>
              <Download className="mr-1.5 size-4" />
              CSV de los usos
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-md border p-2" title={hint}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
    </div>
  );
}

/** Tenants que tienen el cupón asignado ahora, y quitárselo (mejora 2). */
function TenantsDialog({
  coupon,
  onClose,
}: {
  coupon: PlatformCouponDto | null;
  onClose: () => void;
}) {
  const list = useCouponTenants(coupon?.id ?? null);
  const qc = useQueryClient();
  const ask = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [removing, setRemoving] = useState<string | null>(null);
  async function removeFrom(tenantId: string, tenantName: string) {
    if (!coupon) return;
    const ok = await ask({
      title: `¿Quitar el cupón ${coupon.code} a ${tenantName}?`,
      description:
        'Sus próximas cuotas se cobrarán sin el descuento. Lo ya cobrado no cambia y el canje no se devuelve.',
      confirmLabel: 'Quitar cupón',
      destructive: true,
    });
    if (!ok) return;
    setRemoving(tenantId);
    try {
      await adminApiFetch(`/admin/tenants/${tenantId}/subscription-coupon`, { method: 'DELETE' });
      toast.success('Cupón quitado.');
      void qc.invalidateQueries({ queryKey: ['admin', 'coupons'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
    } finally {
      setRemoving(null);
    }
  }
  const d = list.data;
  return (
    <Dialog open={!!coupon} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="pr-6">Tenants con el cupón {coupon?.code}</DialogTitle>
          {d && (
            <DialogDescription>
              {d.items.length} {d.items.length === 1 ? 'tenant lo tiene' : 'tenants lo tienen'}{' '}
              asignado · le descuentan {eur(d.monthlyDiscount)} al mes en total (sin IVA)
            </DialogDescription>
          )}
        </DialogHeader>
        {list.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : list.isError ? (
          <AdminError onRetry={() => void list.refetch()} />
        ) : !d || d.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Ya no lo tiene ningún tenant.</p>
        ) : (
          <ul className="divide-y text-sm">
            {d.items.map((t) => (
              <li
                key={t.tenantId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div className="min-w-0">
                  <a href={`/admin/tenants/${t.tenantId}`} className="font-medium hover:underline">
                    {t.tenantName}
                  </a>
                  <p className="text-xs text-muted-foreground">
                    {t.planName} · {MODE_LABEL[t.billingMode] ?? t.billingMode}
                    {t.source ? ` · ${couponRedemptionSourceLabel(t.source)}` : ''}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t.finished
                      ? 'Ya no le descuenta'
                      : t.months == null
                        ? 'Para siempre'
                        : t.endsAt
                          ? `Hasta el ${fmtDate(t.endsAt)}`
                          : `${t.months} ${t.months === 1 ? 'mes' : 'meses'} desde su próxima cuota`}
                    {t.monthlyDiscount > 0 ? ` · −${eur(t.monthlyDiscount)} al mes` : ''}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  disabled={!isSuperadmin || removing === t.tenantId}
                  title={isSuperadmin ? undefined : 'Solo el rol superadmin quita cupones'}
                  onClick={() => void removeFrom(t.tenantId, t.tenantName)}
                >
                  Quitar
                </Button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CouponDialog({
  open,
  coupon,
  copyOf,
  takenCodes,
  onClose,
}: {
  open: boolean;
  coupon: PlatformCouponDto | null;
  /** «Duplicar»: un cupón nuevo con las condiciones de este. */
  copyOf: PlatformCouponDto | null;
  takenCodes: string[];
  onClose: () => void;
}) {
  const create = useCreateCoupon();
  const update = useUpdateCoupon();
  const confirm = useConfirm();
  const isEdit = coupon !== null;

  // `open` fuerza el remount del contenido → el estado interno se inicializa
  // desde `coupon` cada vez que se abre el diálogo.
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        {open ? (
          <CouponForm
            coupon={coupon}
            copyOf={coupon ? null : copyOf}
            takenCodes={takenCodes}
            isEdit={isEdit}
            pending={create.isPending || update.isPending}
            onSubmit={async (values) => {
              try {
                if (
                  isEdit &&
                  coupon?.isActive &&
                  !values.isActive &&
                  !(await confirm({
                    title: `¿Desactivar el cupón ${coupon.code}?`,
                    description:
                      'Nadie más podrá canjearlo. Quien ya lo tiene asignado lo conserva (lo puedes quitar desde su estado de cuenta).',
                    destructive: true,
                  }))
                )
                  return;
                if (isEdit && coupon) {
                  // Solo lo que ha cambiado (una fecha que no se toca no se reenvía).
                  const input: Record<string, unknown> = {};
                  if (values.discountType !== coupon.discountType)
                    input.discountType = values.discountType;
                  if (values.discountValue !== coupon.discountValue)
                    input.discountValue = values.discountValue;
                  if (values.validUntil !== coupon.validUntil) input.validUntil = values.validUntil;
                  if (values.validFrom !== coupon.validFrom) input.validFrom = values.validFrom;
                  if (values.maxUses !== coupon.maxUses) input.maxUses = values.maxUses;
                  if (values.isActive !== coupon.isActive) input.isActive = values.isActive;
                  if (JSON.stringify(values.planIds) !== JSON.stringify(coupon.planIds))
                    input.planIds = values.planIds;
                  if (values.durationMonths !== coupon.durationMonths)
                    input.durationMonths = values.durationMonths;
                  if (values.oncePerTenant !== coupon.oncePerTenant)
                    input.oncePerTenant = values.oncePerTenant;
                  if (values.salesAllowed !== coupon.salesAllowed)
                    input.salesAllowed = values.salesAllowed;
                  if (Object.keys(input).length > 0) {
                    await update.mutateAsync({ id: coupon.id, input });
                  }
                  toast.success('Cupón actualizado.');
                } else {
                  await create.mutateAsync({
                    code: values.code,
                    discountType: values.discountType,
                    discountValue: values.discountValue,
                    validUntil: values.validUntil,
                    maxUses: values.maxUses,
                    isActive: values.isActive,
                    planIds: values.planIds,
                    durationMonths: values.durationMonths,
                    oncePerTenant: values.oncePerTenant,
                    validFrom: values.validFrom,
                    salesAllowed: values.salesAllowed,
                  });
                  toast.success('Cupón creado.');
                }
                onClose();
              } catch (err) {
                toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
              }
            }}
            onCancel={onClose}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

interface FormValues {
  code: string;
  discountType: DiscountType;
  discountValue: number;
  validUntil: string | null;
  maxUses: number | null;
  isActive: boolean;
  planIds: string[];
  durationMonths: number | null;
  oncePerTenant: boolean;
  validFrom: string | null;
  salesAllowed: boolean;
}

function CouponForm({
  coupon,
  copyOf,
  takenCodes,
  isEdit,
  pending,
  onSubmit,
  onCancel,
}: {
  coupon: PlatformCouponDto | null;
  copyOf: PlatformCouponDto | null;
  takenCodes: string[];
  isEdit: boolean;
  pending: boolean;
  onSubmit: (values: FormValues) => void;
  onCancel: () => void;
}) {
  // «Duplicar» parte de las condiciones del original con otro código; las
  // fechas, si ya pasaron, no se copian (nacería caducado).
  const src = coupon ?? copyOf;
  const now = Date.now();
  const copyDate = (iso: string | null | undefined) =>
    copyOf && iso && new Date(iso).getTime() < now ? null : (iso ?? null);
  const [code, setCode] = useState(
    coupon?.code ?? (copyOf ? duplicateCouponCode(copyOf.code, takenCodes) : ''),
  );
  const [discountType, setDiscountType] = useState<DiscountType>(src?.discountType ?? 'percentage');
  const [discountValue, setDiscountValue] = useState(String(src?.discountValue ?? ''));
  // Los días en hora de España (antes se leía el día en UTC y cada «Guardar»
  // adelantaba «Válido desde» un día).
  const [validUntil, setValidUntil] = useState(madridDay(copyDate(src?.validUntil)));
  const [maxUses, setMaxUses] = useState(src?.maxUses != null ? String(src.maxUses) : '');
  const [isActive, setIsActive] = useState(coupon?.isActive ?? true);
  const [planIds, setPlanIds] = useState<string[]>(src?.planIds ?? []);
  const [durationMonths, setDurationMonths] = useState(
    src?.durationMonths != null ? String(src.durationMonths) : '',
  );
  const [oncePerTenant, setOncePerTenant] = useState(src?.oncePerTenant ?? false);
  const [salesAllowed, setSalesAllowed] = useState(src?.salesAllowed ?? false);
  const [validFrom, setValidFrom] = useState(madridDay(copyDate(src?.validFrom)));
  const plans = useAdminAllPlans();
  const resync = useResyncCouponStripe();
  // Con canjes, tipo y valor no se cambian (decisión 5): se crea otro cupón.
  const locked = !!coupon && (coupon.usedCount > 0 || coupon.assignedTenants > 0);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const value = Number(discountValue.replace(',', '.'));
    const cleanCode = code.replace(/\s+/g, '').toUpperCase();
    if (!isEdit && !/^[A-Z0-9_-]{2,60}$/.test(cleanCode)) {
      toast.error('El código lleva de 2 a 60 letras, números, guiones o guiones bajos.');
      return;
    }
    if (!(value > 0)) {
      toast.error('El valor del descuento debe ser mayor que 0.');
      return;
    }
    if (discountType === 'percentage' && value > 100) {
      toast.error('Un descuento porcentual no puede superar el 100%.');
      return;
    }
    if (validFrom && validUntil && validFrom >= validUntil) {
      toast.error('«Válido desde» tiene que ser anterior a «Caduca».');
      return;
    }
    const maxUsesNum = maxUses.trim() ? Math.floor(Number(maxUses)) : null;
    if (coupon && maxUsesNum != null && maxUsesNum < coupon.usedCount) {
      toast.error(`Ya lo han canjeado ${coupon.usedCount}: los usos máximos no pueden ser menos.`);
      return;
    }
    // Una fecha que no se ha tocado se conserva tal cual (no se recalcula).
    const sameUntil = coupon && validUntil === madridDay(coupon.validUntil);
    const sameFrom = coupon && validFrom === madridDay(coupon.validFrom);
    onSubmit({
      code: cleanCode,
      discountType,
      discountValue: value,
      validUntil: sameUntil
        ? coupon.validUntil
        : validUntil
          ? new Date(new Date(madridIso(validUntil, '23:59')).getTime() + 59_000).toISOString()
          : null,
      maxUses: maxUsesNum && maxUsesNum > 0 ? maxUsesNum : null,
      isActive,
      planIds,
      durationMonths: durationMonths.trim()
        ? Math.max(1, Math.floor(Number(durationMonths)))
        : null,
      oncePerTenant,
      validFrom: sameFrom ? coupon.validFrom : validFrom ? madridIso(validFrom, '00:00') : null,
      salesAllowed,
    });
  }

  // Los planes activos y, si ya los tenía marcados, también los desactivados.
  const planOptions = (plans.data ?? []).filter((p) => p.isActive || planIds.includes(p.id));

  return (
    <form onSubmit={submit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>
          {isEdit ? 'Editar cupón' : copyOf ? `Duplicar ${copyOf.code}` : 'Nuevo cupón'}
        </DialogTitle>
        <DialogDescription>
          El tenant lo canjea una vez (el super admin al registrar un pago o desde su estado de
          cuenta, o él mismo en Suscripción) y queda asignado a su suscripción: descuenta la cuota
          del plan, no los extras, durante los meses indicados.
        </DialogDescription>
      </DialogHeader>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="coupon-code" className="text-xs text-muted-foreground">
            Código
          </Label>
          <Input
            id="coupon-code"
            value={code}
            disabled={isEdit}
            onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, ''))}
            placeholder="BLACKFRIDAY"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="coupon-type" className="text-xs text-muted-foreground">
            Tipo
          </Label>
          <Select
            value={discountType}
            onValueChange={(v) => setDiscountType(v as DiscountType)}
            disabled={locked}
          >
            <SelectTrigger id="coupon-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="percentage">Porcentaje (%)</SelectItem>
              <SelectItem value="fixed">Importe fijo al mes (€)</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="coupon-value" className="text-xs text-muted-foreground">
            Valor ({discountType === 'percentage' ? '%' : '€ al mes'})
          </Label>
          <Input
            id="coupon-value"
            inputMode="decimal"
            value={discountValue}
            disabled={locked}
            onChange={(e) => setDiscountValue(e.target.value)}
            placeholder={discountType === 'percentage' ? '10' : '5,00'}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="coupon-max" className="text-xs text-muted-foreground">
            Tenants que lo pueden canjear (opcional)
          </Label>
          <Input
            id="coupon-max"
            type="number"
            min={Math.max(1, coupon?.usedCount ?? 1)}
            value={maxUses}
            onChange={(e) => setMaxUses(e.target.value)}
            placeholder="Sin límite"
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Caduca (opcional)</Label>
          <OptionalDateSelect value={validUntil} onChange={setValidUntil} />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Válido desde (opcional)</Label>
          <OptionalDateSelect value={validFrom} onChange={setValidFrom} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="coupon-months" className="text-xs text-muted-foreground">
            Meses de descuento (opcional)
          </Label>
          <Input
            id="coupon-months"
            type="number"
            min={1}
            value={durationMonths}
            onChange={(e) => setDurationMonths(e.target.value)}
            placeholder={oncePerTenant ? '1' : 'Siempre'}
          />
        </div>
        {locked && (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            Ya se ha canjeado: el tipo y el valor no se pueden cambiar (lo que pagan quienes lo
            tienen no cambia). Para otra campaña, crea otro cupón.
          </p>
        )}
        <div className="space-y-1.5 sm:col-span-2">
          <Label className="text-xs text-muted-foreground">Solo para estos planes</Label>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {planOptions.map((p) => (
              <label key={p.id} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={planIds.includes(p.id)}
                  onChange={(e) =>
                    setPlanIds((list) =>
                      e.target.checked ? [...list, p.id] : list.filter((x) => x !== p.id),
                    )
                  }
                />
                {p.name}
                {!p.isActive && (
                  <span className="text-xs text-muted-foreground">(desactivado)</span>
                )}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Sin marcar ninguno, vale para todos. Si el tenant pasa a un plan que no está marcado,
            deja de descontar.
          </p>
        </div>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={oncePerTenant}
            onChange={(e) => setOncePerTenant(e.target.checked)}
          />
          <span>
            Un solo canje por tenant
            <span className="block text-xs text-muted-foreground">
              Si se le quita o se le acaba, no lo puede volver a canjear. Sin «meses de descuento»,
              descuenta un mes.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={salesAllowed}
            onChange={(e) => setSalesAllowed(e.target.checked)}
          />
          <span>
            Lo pueden usar los comerciales
            <span className="block text-xs text-muted-foreground">
              Aparece en sus propuestas. Los demás cupones no los pueden ofrecer.
            </span>
          </span>
        </label>
        <label className="flex items-center gap-2 text-sm sm:col-span-2">
          <input
            type="checkbox"
            checked={isActive}
            onChange={(e) => setIsActive(e.target.checked)}
          />
          Activo (se puede canjear)
        </label>
        <p className="text-xs text-muted-foreground sm:col-span-2">
          Sin «meses de descuento» el cupón descuenta para siempre. En un pago anual descuenta la
          parte de esos meses (3 meses = 3/12 de la anualidad). Desactivarlo o que caduque solo
          impide canjes nuevos: quien ya lo tiene lo conserva.
        </p>
      </div>

      <DialogFooter className="flex-wrap gap-2">
        {isEdit && coupon && (
          <Button
            type="button"
            variant="ghost"
            className="mr-auto"
            disabled={resync.isPending}
            onClick={async () => {
              try {
                const res = await resync.mutateAsync(coupon.id);
                toast.success(
                  res.stripeReady
                    ? 'Cupón rehecho en Stripe.'
                    : 'Stripe no está configurado: el cupón vale por las demás vías.',
                );
              } catch (err) {
                toast.error(err instanceof ApiError ? err.body.message : 'No se pudo rehacer.');
              }
            }}
          >
            Rehacer en Stripe
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="submit" disabled={pending}>
          {pending ? 'Guardando…' : isEdit ? 'Guardar' : 'Crear cupón'}
        </Button>
      </DialogFooter>
    </form>
  );
}
