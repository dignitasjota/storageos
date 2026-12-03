'use client';

import { installmentSelectionTotal } from '@storageos/shared';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { AdminTenantAccountDto, SaasPaymentProviderValue } from '@storageos/shared';

import { DateSelect } from '@/components/month-year-select';
import { Button } from '@/components/ui/button';
import { DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useRecordInstallmentPayment } from '@/lib/admin/cobros-hooks';
import { ApiError } from '@/lib/auth/api';
import { formatEur } from '@/lib/format';

const PROVIDERS: { value: Exclude<SaasPaymentProviderValue, 'stripe' | 'sepa'>; label: string }[] =
  [
    { value: 'bank_transfer', label: 'Transferencia' },
    { value: 'cash', label: 'Efectivo' },
    { value: 'paypal', label: 'PayPal' },
    { value: 'other', label: 'Otro' },
  ];

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

/** Suma meses a una fecha (UTC) sin desbordar el fin de mes, como el servidor. */
function addMonthsUtc(iso: string, months: number): string {
  const d = new Date(iso);
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes()),
  );
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.toISOString();
}

interface AddonOwed {
  tenantAddonId: string;
  name: string;
  monthly: number;
  periods: number;
  since: string;
  expectedDue: string;
}

/** Extras cobrados aparte con meses vencidos (de la cuenta del tenant). */
export function addonsOwed(account: AdminTenantAccountDto | undefined): AddonOwed[] {
  return (account?.addonCharges ?? [])
    .filter((c) => c.tenantAddonId && (c.overduePeriods ?? 0) > 0 && c.overdueSince)
    .map((c) => ({
      tenantAddonId: c.tenantAddonId!,
      name: c.lines[0]?.label ?? 'Extra',
      monthly: c.monthly ?? c.total,
      periods: c.overduePeriods!,
      since: c.overdueSince!,
      expectedDue: c.date,
    }));
}

/** ¿Hay cuotas vencidas que se puedan marcar? */
export function hasInstallments(account: AdminTenantAccountDto | undefined): boolean {
  return (account?.overdue?.installments.length ?? 0) > 0 || addonsOwed(account).length > 0;
}

/**
 * «Registrar pago» por cuotas: las cuotas vencidas (la suscripción y cada
 * extra, con su fecha e importe) con casillas. Se pagan por orden (de la más
 * antigua a la más reciente): marcar una marca las anteriores. El importe sale
 * de lo marcado (se puede cambiar; avisa si no cuadra) y el servidor salda
 * exactamente lo marcado.
 */
export function InstallmentPaymentForm({
  tenantId,
  account,
  onDone,
  onCancel,
  onFreeMode,
}: {
  tenantId: string;
  account: AdminTenantAccountDto;
  onDone: () => void;
  onCancel: () => void;
  /** Cambiar al pago libre (sin cuotas: por adelantado, otro importe…). */
  onFreeMode: () => void;
}) {
  const record = useRecordInstallmentPayment(tenantId);
  const overdue = account.overdue;
  const installments = overdue?.installments ?? [];
  const addons = useMemo(() => addonsOwed(account), [account]);
  const stripeOwed = account.billingMode === 'stripe' && !!overdue;
  const firstInBank = installments.findIndex((i) => i.inBank);
  // Se pagan por orden: con la primera en el banco, ninguna; si no, hasta la
  // que esté en el banco.
  const maxPlan = firstInBank === -1 ? installments.length : firstInBank;
  const periodMonths = overdue?.periodMonths ?? 1;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });

  const [settleStripe, setSettleStripe] = useState(false);
  const [planCount, setPlanCount] = useState(0);
  const [addonMonths, setAddonMonths] = useState<Record<string, number>>({});
  const [provider, setProvider] = useState<(typeof PROVIDERS)[number]['value']>('bank_transfer');
  const [amount, setAmount] = useState('');
  const [amountTouched, setAmountTouched] = useState(false);
  const [paidAt, setPaidAt] = useState('');
  const [note, setNote] = useState('');

  // Por defecto, todo lo que debe (salvo la cuota de Stripe, que se marca a
  // propósito). Solo al abrir: si la cuenta se recarga, no se pierde lo marcado.
  const [initialized, setInitialized] = useState(false);
  useEffect(() => {
    if (initialized) return;
    setInitialized(true);
    setPlanCount(stripeOwed ? 0 : maxPlan);
    setAddonMonths(Object.fromEntries(addons.map((a) => [a.tenantAddonId, a.periods])));
  }, [initialized, maxPlan, stripeOwed, addons]);

  const planAllowed = !stripeOwed || settleStripe;
  const effectivePlan = planAllowed ? planCount : 0;
  const expected = installmentSelectionTotal({
    planInstallments: installments.map((i) => i.amount),
    planCount: effectivePlan,
    addons: addons.map((a) => ({ monthly: a.monthly, months: addonMonths[a.tenantAddonId] ?? 0 })),
  });

  useEffect(() => {
    if (!amountTouched) setAmount(expected > 0 ? expected.toFixed(2) : '');
  }, [expected, amountTouched]);

  const amountNum = Number(amount.replace(',', '.')) || 0;
  const mismatch = amountTouched && expected > 0 && Math.abs(amountNum - expected) >= 0.01;
  const selectedAddons = addons.filter((a) => (addonMonths[a.tenantAddonId] ?? 0) > 0);
  const nothing = effectivePlan === 0 && selectedAddons.length === 0;

  function togglePlan(index: number, checked: boolean) {
    setPlanCount(checked ? index + 1 : index);
  }
  function toggleAddonMonth(id: string, index: number, checked: boolean) {
    setAddonMonths((m) => ({ ...m, [id]: checked ? index + 1 : index }));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (nothing) {
      toast.error('Marca al menos una cuota o un mes de un extra.');
      return;
    }
    if (amountNum <= 0) {
      toast.error('Indica el importe cobrado.');
      return;
    }
    if (paidAt && paidAt > today) {
      toast.error('La fecha del pago no puede ser posterior a hoy.');
      return;
    }
    try {
      const res = await record.mutateAsync({
        provider,
        amount: amountNum,
        currency: 'EUR',
        planInstallments: effectivePlan,
        addons: selectedAddons.map((a) => ({
          tenantAddonId: a.tenantAddonId,
          months: addonMonths[a.tenantAddonId]!,
          expectedDue: a.expectedDue,
        })),
        ...(stripeOwed && effectivePlan > 0 ? { settleStripe: true } : {}),
        ...(paidAt ? { paidAt: new Date(`${paidAt}T12:00:00`).toISOString() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      if (res.deduplicated) {
        toast.info('Ese pago ya se había registrado hace un momento: no se ha duplicado.');
      } else if (res.stillOwed > 0) {
        toast.warning(`Pago registrado; aún debe ${formatEur(res.stillOwed)}.`);
      } else {
        toast.success('Pago registrado: está al día.');
      }
      onDone();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo registrar el pago.');
    }
  }

  return (
    <form onSubmit={onSubmit} className="min-w-0 space-y-4">
      {stripeOwed ? (
        <label className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={settleStripe}
            onChange={(e) => {
              setSettleStripe(e.target.checked);
              setPlanCount(e.target.checked ? maxPlan : 0);
            }}
          />
          <span>
            Saldar la cuota fallida de Stripe
            <span className="block text-xs">
              Cancela su suscripción de Stripe (deja de reintentar la tarjeta), pasa a pago a mano y
              este pago salda la cuota desde el {overdue ? day(overdue.since) : '—'}.
            </span>
          </span>
        </label>
      ) : null}

      {installments.length > 0 ? (
        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-xs font-medium text-muted-foreground">
            Cuotas de la suscripción{periodMonths > 1 ? ' (anuales)' : ''}
          </legend>
          {installments.map((inst, idx) => {
            const disabled = !planAllowed || idx >= maxPlan;
            return (
              <label
                key={inst.date}
                className={`flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm ${disabled ? 'opacity-60' : ''}`}
              >
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={idx < effectivePlan}
                    disabled={disabled}
                    onChange={(e) => togglePlan(idx, e.target.checked)}
                  />
                  <span>
                    Cuota del {day(inst.date)}
                    {inst.inBank ? (
                      <span className="ml-1 text-xs text-amber-700 dark:text-amber-400">
                        · adeudo SEPA en el banco
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="tabular-nums">{formatEur(inst.amount)}</span>
              </label>
            );
          })}
          {overdue?.coupon ? (
            <p className="text-xs text-muted-foreground">
              Con el cupón {overdue.coupon.code} (ya descontado en las cuotas que le tocan).
            </p>
          ) : null}
          {overdue?.collecting === 'redsys_charging' ||
          overdue?.collecting === 'redsys_unanswered' ? (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              Hay un cobro con su tarjeta guardada sin respuesta del banco: comprueba que no se ha
              cobrado antes de registrar otro pago.
            </p>
          ) : null}
        </fieldset>
      ) : null}

      {addons.map((a) => (
        <fieldset key={a.tenantAddonId} className="space-y-1.5">
          <legend className="mb-1 text-xs font-medium text-muted-foreground">
            Extra {a.name} (se cobra aparte)
          </legend>
          {Array.from({ length: a.periods }, (_, m) => {
            const date = addMonthsUtc(a.since, m);
            return (
              <label
                key={date}
                className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
              >
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={m < (addonMonths[a.tenantAddonId] ?? 0)}
                    onChange={(e) => toggleAddonMonth(a.tenantAddonId, m, e.target.checked)}
                  />
                  Mes del {day(date)}
                </span>
                <span className="tabular-nums">{formatEur(a.monthly)}</span>
              </label>
            );
          })}
        </fieldset>
      ))}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1.5">
          <Label className="text-xs text-muted-foreground">Origen</Label>
          <Select value={provider} onValueChange={(v) => setProvider(v as typeof provider)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PROVIDERS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Importe cobrado, con IVA (EUR)</Label>
          <Input
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            value={amount}
            onChange={(e) => {
              setAmountTouched(true);
              setAmount(e.target.value);
            }}
          />
          {amountTouched && expected > 0 ? (
            <button
              type="button"
              className="text-xs text-primary hover:underline"
              onClick={() => {
                setAmountTouched(false);
                setAmount(expected.toFixed(2));
              }}
            >
              Volver a {formatEur(expected)}
            </button>
          ) : null}
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Fecha del pago</Label>
          <DateSelect max={today} value={paidAt} onChange={(v) => setPaidAt(v ?? today)} />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Nota (opcional)</Label>
          <Textarea
            rows={1}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Nº de recibo, referencia…"
          />
        </div>
      </div>

      {mismatch ? (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
          Lo marcado suma {formatEur(expected)} y has escrito {formatEur(amountNum)}. Se dan por
          pagadas igualmente las cuotas marcadas
          {amountNum < expected ? ' y la diferencia queda como descuento' : ''}. Si es un pago
          parcial, desmarca las cuotas que no cubre.
        </p>
      ) : null}

      <p className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">
        {nothing
          ? 'Marca las cuotas que paga.'
          : [
              effectivePlan > 0
                ? `${effectivePlan} ${effectivePlan === 1 ? 'cuota' : 'cuotas'} de la suscripción (hasta el ${day(addMonthsUtc(installments[0]!.date, effectivePlan * periodMonths))})`
                : null,
              ...selectedAddons.map(
                (a) =>
                  `${a.name}: ${addonMonths[a.tenantAddonId]} ${addonMonths[a.tenantAddonId] === 1 ? 'mes' : 'meses'}`,
              ),
            ]
              .filter(Boolean)
              .join(' · ')}
      </p>

      <button
        type="button"
        className="text-left text-xs text-primary hover:underline"
        onClick={onFreeMode}
      >
        Otro pago (por adelantado, otro importe…)
      </button>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="submit" disabled={record.isPending || nothing}>
          {record.isPending ? 'Guardando…' : `Registrar ${formatEur(amountNum)}`}
        </Button>
      </DialogFooter>
    </form>
  );
}
