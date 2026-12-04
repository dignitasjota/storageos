'use client';

import { Loader2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { PlatformCouponDto } from '@storageos/shared';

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
import {
  useAdminAllPlans,
  useAdminCoupons,
  useCouponRedemptions,
  useCreateCoupon,
  useDeleteCoupon,
  useResyncCouponStripe,
  useUpdateCoupon,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';

type DiscountType = 'percentage' | 'fixed';

const TZ = 'Europe/Madrid';
const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('es-ES', { timeZone: TZ }) : 'Nunca';

/** El día (AAAA-MM-DD) en hora de España de un instante (antes se tomaba en UTC). */
function madridDay(iso: string | null): string {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(iso));
}

/** Estado real del cupón: activo, inactivo, caducado, agotado o aún no vale. */
function couponStatus(c: PlatformCouponDto): { label: string; tone: 'ok' | 'off' } {
  const now = Date.now();
  if (!c.isActive) return { label: 'Inactivo', tone: 'off' };
  if (c.validUntil && new Date(c.validUntil).getTime() < now)
    return { label: 'Caducado', tone: 'off' };
  if (c.maxUses != null && c.usedCount >= c.maxUses) return { label: 'Agotado', tone: 'off' };
  if (c.validFrom && new Date(c.validFrom).getTime() > now)
    return { label: `Desde el ${fmtDate(c.validFrom)}`, tone: 'off' };
  return { label: 'Activo', tone: 'ok' };
}

function discountLabel(c: PlatformCouponDto): string {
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

export default function AdminCouponsPage() {
  const coupons = useAdminCoupons();
  const plans = useAdminAllPlans();
  const remove = useDeleteCoupon();
  const ask = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<PlatformCouponDto | null>(null);
  const [usesOf, setUsesOf] = useState<PlatformCouponDto | null>(null);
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

  const rows = coupons.data ?? [];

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
        <Button
          disabled={!isSuperadmin}
          title={isSuperadmin ? undefined : 'Solo el rol superadmin crea cupones'}
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
        >
          Nuevo cupón
        </Button>
      </div>

      {rows.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            No hay cupones. Crea uno para ofrecer un descuento en el cobro de la suscripción.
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
                <th className="p-2" title="Suscripciones que lo tienen asignado ahora">
                  Lo tienen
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
                  <td className="p-2 whitespace-nowrap">{c.assignedTenants}</td>
                  <td className="space-x-1 p-2 whitespace-nowrap">
                    {(() => {
                      const st = couponStatus(c);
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

      <CouponDialog open={dialogOpen} coupon={editing} onClose={() => setDialogOpen(false)} />
      <UsesDialog coupon={usesOf} onClose={() => setUsesOf(null)} />
    </div>
  );
}

function UsesDialog({
  coupon,
  onClose,
}: {
  coupon: PlatformCouponDto | null;
  onClose: () => void;
}) {
  const uses = useCouponRedemptions(coupon?.id ?? null);
  const eur = (n: number) => n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
  return (
    <Dialog open={!!coupon} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Canjes del cupón {coupon?.code}</DialogTitle>
          {uses.data && (
            <DialogDescription>
              {uses.data.tenants} {uses.data.tenants === 1 ? 'tenant lo ha' : 'tenants lo han'}{' '}
              canjeado · {eur(uses.data.totalDiscount)} descontados en sus cobros
            </DialogDescription>
          )}
        </DialogHeader>
        {uses.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : uses.isError ? (
          <AdminError onRetry={() => void uses.refetch()} />
        ) : (uses.data?.items ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">Aún no lo ha canjeado nadie.</p>
        ) : (
          <ul className="max-h-80 divide-y overflow-y-auto text-sm">
            {uses.data!.items.map((u) => (
              <li key={u.id} className="flex justify-between gap-2 py-2">
                <span>
                  <a href={`/admin/tenants/${u.tenantId}`} className="hover:underline">
                    {u.tenantName}
                  </a>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {u.source === 'stripe' ? 'Canjeado al pagar con Stripe' : 'Canjeado'}
                  </span>
                </span>
                <span className="text-right text-xs text-muted-foreground">
                  {u.discount != null && (
                    <span className="mr-2 font-medium text-foreground">−{eur(u.discount)}</span>
                  )}
                  {new Date(u.createdAt).toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid' })}
                </span>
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
  onClose,
}: {
  open: boolean;
  coupon: PlatformCouponDto | null;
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
  isEdit,
  pending,
  onSubmit,
  onCancel,
}: {
  coupon: PlatformCouponDto | null;
  isEdit: boolean;
  pending: boolean;
  onSubmit: (values: FormValues) => void;
  onCancel: () => void;
}) {
  const [code, setCode] = useState(coupon?.code ?? '');
  const [discountType, setDiscountType] = useState<DiscountType>(
    coupon?.discountType ?? 'percentage',
  );
  const [discountValue, setDiscountValue] = useState(String(coupon?.discountValue ?? ''));
  // Los días en hora de España (antes se leía el día en UTC y cada «Guardar»
  // adelantaba «Válido desde» un día).
  const [validUntil, setValidUntil] = useState(madridDay(coupon?.validUntil ?? null));
  const [maxUses, setMaxUses] = useState(coupon?.maxUses != null ? String(coupon.maxUses) : '');
  const [isActive, setIsActive] = useState(coupon?.isActive ?? true);
  const [planIds, setPlanIds] = useState<string[]>(coupon?.planIds ?? []);
  const [durationMonths, setDurationMonths] = useState(
    coupon?.durationMonths != null ? String(coupon.durationMonths) : '',
  );
  const [oncePerTenant, setOncePerTenant] = useState(coupon?.oncePerTenant ?? false);
  const [salesAllowed, setSalesAllowed] = useState(coupon?.salesAllowed ?? false);
  const [validFrom, setValidFrom] = useState(madridDay(coupon?.validFrom ?? null));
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
        <DialogTitle>{isEdit ? 'Editar cupón' : 'Nuevo cupón'}</DialogTitle>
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
