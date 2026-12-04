'use client';

import { couponStatusOf } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { useAdminTenantAccount } from '@/lib/admin/hooks';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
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
  useAdminCoupons,
  useAssignSubscriptionCoupon,
  useRemoveSubscriptionCoupon,
  useSubscriptionCouponPreview,
} from '@/lib/admin/hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';

type AccountCoupon = NonNullable<ReturnType<typeof useAdminTenantAccount>['data']>['coupon'];

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid' });

/**
 * Cupón asignado a la suscripción (mejora 2): qué descuenta y hasta cuándo, y
 * asignar uno (con lo que pagaría en su próxima cuota antes de confirmar),
 * cambiarlo por otro o quitarlo. Descuenta la cuota del plan por cualquier vía.
 */
export function SubscriptionCouponRow({
  tenantId,
  coupon,
}: {
  tenantId: string;
  coupon: AccountCoupon;
}) {
  const remove = useRemoveSubscriptionCoupon(tenantId);
  const ask = useConfirm();
  const isSuperadmin = useIsSuperadmin();
  const [assigning, setAssigning] = useState(false);
  const notAllowed = isSuperadmin ? undefined : 'Solo el rol superadmin asigna y quita cupones';

  const summary = coupon
    ? (() => {
        const value =
          coupon.discountType === 'percentage'
            ? `${coupon.discountValue} %`
            : `${formatEur(coupon.discountValue)} al mes`;
        const length =
          coupon.months == null
            ? 'para siempre'
            : coupon.endsAt
              ? `hasta el ${day(coupon.endsAt)}`
              : `${coupon.months} ${coupon.months === 1 ? 'mes' : 'meses'} desde su próxima cuota`;
        return (
          <>
            <span className="font-medium">Cupón {coupon.code}</span>: {value} de la cuota del plan,{' '}
            {coupon.finished ? 'ya no descuenta' : length}.
          </>
        );
      })()
    : 'Sin cupón de descuento.';

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
      <p className="text-xs">{summary}</p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          disabled={!isSuperadmin}
          title={notAllowed}
          onClick={() => setAssigning(true)}
        >
          {coupon ? 'Cambiar cupón' : 'Asignar cupón'}
        </Button>
        {coupon && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={!isSuperadmin || remove.isPending}
            title={notAllowed}
            onClick={async () => {
              const ok = await ask({
                title: `¿Quitar el cupón ${coupon.code}?`,
                description:
                  'Sus próximas cuotas se cobrarán sin el descuento. Lo ya cobrado no cambia y el canje no se devuelve.',
                confirmLabel: 'Quitar cupón',
                destructive: true,
              });
              if (!ok) return;
              try {
                await remove.mutateAsync();
                toast.success('Cupón quitado.');
              } catch (err) {
                toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
              }
            }}
          >
            Quitar cupón
          </Button>
        )}
      </div>
      {assigning && (
        <AssignCouponDialog
          tenantId={tenantId}
          current={coupon?.code ?? null}
          onClose={() => setAssigning(false)}
        />
      )}
    </div>
  );
}

function AssignCouponDialog({
  tenantId,
  current,
  onClose,
}: {
  tenantId: string;
  current: string | null;
  onClose: () => void;
}) {
  const coupons = useAdminCoupons();
  const assign = useAssignSubscriptionCoupon(tenantId);
  const [code, setCode] = useState('');
  const preview = useSubscriptionCouponPreview(tenantId, code);
  const usable = (coupons.data ?? []).filter(
    (c) => couponStatusOf(c) === 'active' && c.code !== current,
  );
  const p = preview.data;
  const period = p?.cycle === 'yearly' ? 'al año' : 'al mes';
  const error =
    preview.isError && preview.error instanceof ApiError ? preview.error.body.message : null;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{current ? 'Cambiar el cupón' : 'Asignar un cupón'}</DialogTitle>
          <DialogDescription>
            Queda en su suscripción y descuenta la cuota de su plan (no los extras) en sus próximas
            cuotas, pague como pague. Cuenta como un canje del cupón.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {usable.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="assign-coupon-select" className="text-xs text-muted-foreground">
                Cupón activo
              </Label>
              <Select
                value={usable.some((c) => c.code === code) ? code : ''}
                onValueChange={setCode}
              >
                <SelectTrigger id="assign-coupon-select">
                  <SelectValue placeholder="Elige un cupón" />
                </SelectTrigger>
                <SelectContent>
                  {usable.map((c) => (
                    <SelectItem key={c.id} value={c.code}>
                      {c.code} ·{' '}
                      {c.discountType === 'percentage'
                        ? `${c.discountValue} %`
                        : formatEur(c.discountValue)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="assign-coupon-code" className="text-xs text-muted-foreground">
              O escribe el código
            </Label>
            <Input
              id="assign-coupon-code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase().replace(/\s+/g, ''))}
              placeholder="CODIGO"
            />
          </div>
          {preview.isFetching && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
          {error && <p className="text-sm text-destructive">{error}</p>}
          {p && !preview.isFetching && (
            <div className="rounded-md bg-muted/50 p-3 text-sm">
              {p.alreadyAssigned ? (
                <p>Ya tiene este cupón.</p>
              ) : (
                <>
                  <p>
                    Su próxima cuota del plan:{' '}
                    <span className="line-through">{formatEur(p.before)}</span>{' '}
                    <span className="font-medium">{formatEur(p.after)}</span> {period}
                    {p.months == null
                      ? ', para siempre'
                      : ` durante ${p.months} ${p.months === 1 ? 'mes' : 'meses'}`}
                    .
                  </p>
                  {p.replaces && (
                    <p className="text-xs text-muted-foreground">
                      Sustituye al cupón {p.replaces} (un cupón por suscripción).
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={!p || p.alreadyAssigned || preview.isFetching || assign.isPending}
            onClick={async () => {
              try {
                await assign.mutateAsync(p!.code);
                toast.success(`Cupón ${p!.code} asignado.`);
                onClose();
              } catch (err) {
                toast.error(err instanceof ApiError ? err.body.message : 'No se pudo asignar.');
              }
            }}
          >
            {assign.isPending ? 'Asignando…' : 'Asignar'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
