'use client';

import { CalendarClock } from 'lucide-react';
import { toast } from 'sonner';

import type { TenantSubscriptionDto } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';
import { useCancelScheduledPlanChange } from '@/lib/saas-billing/plan-change';

/**
 * Bajada de plan programada al final del periodo pagado (decisión M6): hasta
 * esa fecha conserva su plan y sus funciones. Se puede anular.
 */
export function ScheduledPlanChangeNotice({
  sub,
  canManage,
}: {
  sub: TenantSubscriptionDto;
  canManage: boolean;
}) {
  const cancel = useCancelScheduledPlanChange();
  const ask = useConfirm();
  const s = sub.scheduledPlanChange;
  if (!s) return null;

  async function onCancel() {
    const ok = await ask({
      title: 'Anular el cambio de plan',
      description: `Te quedarás en el plan ${sub.plan.name} y no pasarás al plan ${s!.planName}.`,
      confirmLabel: 'Anular el cambio',
    });
    if (!ok) return;
    try {
      await cancel.mutateAsync();
      toast.success(`Cambio anulado: sigues en el plan ${sub.plan.name}.`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo anular el cambio.');
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-xs text-sky-950 dark:border-sky-900/50 dark:bg-sky-900/10 dark:text-sky-100 sm:flex-row sm:items-center sm:justify-between">
      <p className="flex items-start gap-2">
        <CalendarClock className="mt-0.5 size-4 shrink-0" aria-hidden />
        <span>
          El <strong>{formatDate(s.appliesAt)}</strong> pasas al plan <strong>{s.planName}</strong>{' '}
          ({s.cycle === 'yearly' ? 'anual' : 'mensual'}). Hasta entonces sigues con el plan{' '}
          {sub.plan.name} y todas sus funciones.
        </span>
      </p>
      {canManage && (
        <Button
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => void onCancel()}
          disabled={cancel.isPending}
        >
          {cancel.isPending ? 'Anulando…' : 'Anular el cambio'}
        </Button>
      )}
    </div>
  );
}
