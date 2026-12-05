'use client';

import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';

import type { BillingCycle, SelfPlanChangeChargeDto } from '@storageos/shared';

import { SectionError } from '@/components/dashboard/section-state';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ApiError } from '@/lib/auth/api';
import { formatDate, formatEur } from '@/lib/format';
import { useChangePlan } from '@/lib/saas-billing/hooks';
import { useSelfPlanChangePreview } from '@/lib/saas-billing/plan-change';

const CYCLE: Record<BillingCycle, string> = { monthly: 'al mes', yearly: 'al año' };

/**
 * Cambio de plan o de periodicidad del propio tenant cuando no paga por Stripe
 * (mejora 4): enseña la cuota de hoy y la del plan nuevo con el mismo cálculo
 * que la deuda, desde cuándo vale el precio nuevo y qué gana o pierde, y lo
 * aplica al confirmar (subir, ya; bajar, al final del periodo pagado: M6).
 */
export function PlanChangeDialog({
  target,
  onClose,
}: {
  target: { planId: string; billingCycle: BillingCycle } | null;
  onClose: () => void;
}) {
  const preview = useSelfPlanChangePreview(target);
  const change = useChangePlan();
  const p = preview.data;

  async function confirm() {
    if (!target || !p) return;
    try {
      await change.mutateAsync({ planId: p.planId, billingCycle: p.cycle });
      toast.success(
        p.timing === 'scheduled' && p.appliesAt
          ? `Cambio programado: el ${formatDate(p.appliesAt)} pasas al plan ${p.planName}. Hasta entonces sigues con el tuyo.`
          : p.inTrial
            ? `Tu prueba sigue, ahora con el plan ${p.planName}.`
            : p.readOnly
              ? `Plan ${p.planName} elegido. Págalo para reactivar tu cuenta.`
              : p.effectiveFrom
                ? `Ya tienes el plan ${p.planName}. El precio nuevo se cobra desde el ${formatDate(p.effectiveFrom)}.`
                : `Ya tienes el plan ${p.planName}.`,
      );
      if (p.removedAddons.length > 0 && p.timing !== 'scheduled') {
        toast.info(
          `Ya no pagas aparte ${p.removedAddons.join(', ')}: ${
            p.removedAddons.length > 1 ? 'se han dado' : 'se ha dado'
          } de baja.`,
          { duration: 12_000 },
        );
      }
      onClose();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo cambiar el plan.');
    }
  }

  const sameCycleOnly = p && p.current.planName === p.next.planName;
  return (
    <Dialog open={!!target} onOpenChange={(o) => (!o ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {p
              ? sameCycleOnly
                ? `Pasar a pago ${p.cycle === 'yearly' ? 'anual' : 'mensual'}`
                : `Cambiar al plan ${p.planName}`
              : 'Cambiar de plan'}
          </DialogTitle>
          <DialogDescription>
            {p?.inTrial
              ? 'Estás en prueba: cambias el plan de la prueba. No pagas nada hasta que acabe.'
              : p?.readOnly
                ? 'Tu cuenta está pendiente de pago: este será el plan que pagues.'
                : p?.timing === 'scheduled' && p.appliesAt
                  ? `Bajas de plan: el cambio se aplica el ${formatDate(p.appliesAt)}, cuando acaba lo que ya has pagado. Hasta entonces conservas tu plan y sus funciones, y puedes anularlo.`
                  : 'El cambio es inmediato. Lo que ya has pagado no cambia: el precio nuevo se cobra desde tu siguiente cuota.'}
          </DialogDescription>
        </DialogHeader>
        {preview.isLoading ? (
          <div className="flex h-24 items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : preview.isError ? (
          <SectionError onRetry={() => void preview.refetch()} />
        ) : p ? (
          <div className="space-y-3 text-sm">
            {p.blocked && (
              <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900/50 dark:bg-amber-900/10 dark:text-amber-200">
                {p.blocked.message}
              </p>
            )}
            {p.cycleAdjusted && !p.blocked && (
              <p className="text-xs text-muted-foreground">
                Este plan solo se paga por meses: la cuota será mensual.
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <ChargeBox title="Ahora" charge={p.current} muted />
              <ChargeBox
                title={
                  p.effectiveFrom ? `Desde el ${formatDate(p.effectiveFrom)}` : 'Con el cambio'
                }
                charge={p.next}
              />
            </div>
            {p.featuresGained.length > 0 && (
              <p className="text-xs">
                <span className="font-medium">Ganas:</span> {p.featuresGained.join(', ')}.
              </p>
            )}
            {p.featuresLost.length > 0 && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                <span className="font-medium">Pierdes:</span> {p.featuresLost.join(', ')}.
              </p>
            )}
            {p.removedAddons.length > 0 && (
              <p className="text-xs">
                {p.timing === 'scheduled' ? 'Ese día dejas' : 'Dejas'} de pagar aparte{' '}
                {p.removedAddons.join(', ')} (el plan nuevo{' '}
                {p.removedAddons.length > 1
                  ? 'los incluye o no los admite'
                  : 'lo incluye o no lo admite'}
                ).
              </p>
            )}
            {p.couponLost && (
              <p className="text-xs text-amber-800 dark:text-amber-300">
                Tu cupón {p.couponLost} no vale para este plan: deja de descontar.
              </p>
            )}
            {p.blocked?.code === 'plan_change_with_debt' && (
              <p className="text-xs text-muted-foreground">
                Puedes pagarlo más arriba, en «Pagar con tarjeta o Bizum», o por transferencia.
              </p>
            )}
            {p.blocked?.code === 'yearly_not_with_billing_mode' && (
              <Button asChild variant="outline" size="sm">
                <Link href="/support">Escribir a soporte</Link>
              </Button>
            )}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button onClick={() => void confirm()} disabled={!p?.allowed || change.isPending}>
            {change.isPending
              ? 'Cambiando…'
              : p?.timing === 'scheduled'
                ? 'Programar el cambio'
                : 'Confirmar el cambio'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ChargeBox({
  title,
  charge,
  muted,
}: {
  title: string;
  charge: SelfPlanChangeChargeDto;
  muted?: boolean;
}) {
  return (
    <div className={`rounded-md border p-3 ${muted ? 'bg-muted/40' : 'border-primary'}`}>
      <p className="text-xs text-muted-foreground">{title}</p>
      <p className="font-medium">
        Plan {charge.planName} · {charge.cycle === 'yearly' ? 'anual' : 'mensual'}
      </p>
      <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
        {charge.lines.map((l, i) => (
          <li key={`${l.label}-${i}`} className="flex justify-between gap-2">
            <span>{l.label}</span>
            <span className="tabular-nums">{formatEur(l.amount)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1 flex justify-between border-t pt-1 font-semibold">
        <span>Total</span>
        <span className="tabular-nums">
          {formatEur(charge.total)} {CYCLE[charge.cycle]}
        </span>
      </p>
      <p className="text-[11px] text-muted-foreground">Por cuota, IVA incluido</p>
    </div>
  );
}
