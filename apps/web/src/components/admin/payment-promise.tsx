'use client';

import { PAYMENT_PROMISE_END_LABELS, PAYMENT_PROMISE_MAX_DAYS } from '@storageos/shared';
import { CalendarClock } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { AdminPaymentPromiseDto, PaymentPromiseEndReason } from '@storageos/shared';

import { useConfirm } from '@/components/confirm-provider';
import { DateSelect } from '@/components/month-year-select';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  usePaymentPromises,
  useRemovePaymentPromise,
  useSetPaymentPromise,
} from '@/lib/admin/dunning-hooks';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { formatDate } from '@/lib/format';

const DAY_MS = 86_400_000;

/** Día de Madrid (YYYY-MM-DD) dentro de `days` días. */
function madridDay(days = 0): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + days * DAY_MS));
}

const QUICK = [3, 7, 14, 30];

/** «Promesa hasta el 12 dic.» para una fila o una ficha. */
export function PaymentPromiseBadge({ promise }: { promise: AdminPaymentPromiseDto }) {
  return (
    <span
      className={
        promise.expired
          ? 'inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-800 dark:bg-red-950 dark:text-red-300'
          : 'inline-flex items-center gap-1 rounded-full bg-sky-100 px-2 py-0.5 text-xs text-sky-800 dark:bg-sky-950 dark:text-sky-300'
      }
      title={promise.reason}
    >
      <CalendarClock className="size-3" aria-hidden />
      {promise.expired ? 'Promesa vencida el ' : 'Promesa de pago hasta el '}
      {formatDate(promise.until)}
    </span>
  );
}

/**
 * Diálogo de la promesa de pago de un tenant: «no reclamar hasta el día X»
 * con motivo. Mientras está vigente no se le envían recordatorios ni se le
 * suspende; se cierra sola al pagar y, si vence sin pagar, se avisa.
 */
export function PaymentPromiseDialog({
  tenantId,
  tenantName,
  open,
  onOpenChange,
}: {
  tenantId: string;
  tenantName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const canEdit = useIsSuperadmin();
  const confirm = useConfirm();
  const promises = usePaymentPromises(tenantId, open);
  const set = useSetPaymentPromise(tenantId);
  const remove = useRemovePaymentPromise(tenantId);
  const [until, setUntil] = useState<string | undefined>(madridDay(7));
  const [reason, setReason] = useState('');
  const active = promises.data?.active ?? null;
  const today = madridDay(0);
  const max = madridDay(PAYMENT_PROMISE_MAX_DAYS);
  const tooEarly = !!until && until < today;
  const tooLate = !!until && until > max;
  const canSave = canEdit && !!until && !tooEarly && !tooLate && reason.trim().length >= 3;

  async function onSave() {
    if (!until || !canSave) return;
    try {
      await set.mutateAsync({ until, reason: reason.trim() });
      toast.success(`No se le reclamará hasta el ${formatDate(until)}.`);
      setReason('');
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar la promesa.');
    }
  }

  async function onRemove() {
    const ok = await confirm({
      title: 'Quitar la promesa de pago',
      description:
        'Los recordatorios siguen desde donde iban (un paso por día como mucho). Si ya le tocaba un paso, puede salir mañana.',
      confirmLabel: 'Quitar',
      destructive: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync();
      toast.success('Promesa quitada.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Promesa de pago{tenantName ? ` · ${tenantName}` : ''}</DialogTitle>
          <DialogDescription>
            Hasta ese día (incluido) no se le envían recordatorios, no se le suspende la cuenta ni
            se le quitan los extras. Si paga, se cierra sola; si llega el día sin pagar, te avisamos
            y los recordatorios siguen donde iban.
          </DialogDescription>
        </DialogHeader>

        {active && (
          <div className="space-y-2 rounded-md border p-3 text-sm">
            <PaymentPromiseBadge promise={active} />
            <p>{active.reason}</p>
            <p className="text-xs text-muted-foreground">
              Puesta el {formatDate(active.createdAt)}
              {active.createdByName ? ` por ${active.createdByName}` : ''}.
            </p>
            {canEdit && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void onRemove()}
                disabled={remove.isPending}
              >
                Quitar la promesa
              </Button>
            )}
          </div>
        )}

        {canEdit ? (
          <div className="space-y-3">
            <p className="text-sm font-medium">
              {active ? 'Cambiarla por otra' : 'No reclamar hasta el día'}
            </p>
            <div className="flex flex-wrap gap-2">
              {QUICK.map((d) => (
                <Button
                  key={d}
                  type="button"
                  size="sm"
                  variant={until === madridDay(d) ? 'default' : 'outline'}
                  onClick={() => setUntil(madridDay(d))}
                >
                  {d} días
                </Button>
              ))}
            </div>
            <DateSelect value={until} onChange={setUntil} future years={1} max={max} />
            {(tooEarly || tooLate) && (
              <p className="text-xs text-destructive">
                {tooEarly
                  ? 'No puede ser anterior a hoy.'
                  : `Como mucho, ${PAYMENT_PROMISE_MAX_DAYS} días.`}
              </p>
            )}
            <div className="space-y-1">
              <Label htmlFor="promise-reason">Motivo</Label>
              <Textarea
                id="promise-reason"
                rows={2}
                maxLength={500}
                placeholder="Paga el viernes por transferencia; lo ha dicho por teléfono."
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
          </div>
        ) : (
          <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
            Solo un superadmin puede poner o quitar una promesa de pago.
          </p>
        )}

        {(promises.data?.history.length ?? 0) > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">Promesas anteriores</summary>
            <ul className="mt-2 space-y-1">
              {promises.data!.history.map((h) => (
                <li key={h.id} className="text-xs">
                  Hasta el {formatDate(h.until)} · {h.reason} ·{' '}
                  <span className="text-muted-foreground">
                    {PAYMENT_PROMISE_END_LABELS[h.endedReason as PaymentPromiseEndReason] ??
                      'Cerrada'}
                    {h.endedAt ? ` el ${formatDate(h.endedAt)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}

        {canEdit && (
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cerrar
            </Button>
            <Button onClick={() => void onSave()} disabled={!canSave || set.isPending}>
              {set.isPending ? 'Guardando…' : active ? 'Cambiar la promesa' : 'Guardar la promesa'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Botón (con la promesa vigente si la hay) que abre el diálogo. */
export function PaymentPromiseButton({
  tenantId,
  tenantName,
  promise,
  size = 'sm',
}: {
  tenantId: string;
  tenantName?: string;
  promise?: AdminPaymentPromiseDto | null;
  size?: 'sm' | 'default';
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} variant="outline" onClick={() => setOpen(true)}>
        <CalendarClock className="mr-1 size-4" aria-hidden />
        {promise ? `Promesa hasta el ${formatDate(promise.until)}` : 'Promesa de pago'}
      </Button>
      {open && (
        <PaymentPromiseDialog
          tenantId={tenantId}
          {...(tenantName ? { tenantName } : {})}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </>
  );
}
