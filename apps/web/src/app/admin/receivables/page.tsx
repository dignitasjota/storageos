'use client';

import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import type { AdminCancelledDebtorDto, AdminReceivableDto } from '@storageos/shared';

import { AddManualPaymentDialog } from '@/app/admin/tenants/[id]/saas-payments-card';
import { AdminError } from '@/components/admin/admin-error';
import { PaymentPromiseButton } from '@/components/admin/payment-promise';
import { useConfirm } from '@/components/confirm-provider';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  useAdminReceivables,
  useChargeAddon,
  useRemindReceivable,
  useSuspendTenant,
} from '@/lib/admin/hooks';
import { tenantStatusLabel } from '@/lib/admin/labels';
import { useIsSuperadmin } from '@/lib/admin/use-is-superadmin';
import { ApiError } from '@/lib/auth/api';
import { downloadCsv } from '@/lib/csv';
import { formatEur } from '@/lib/format';

const eur = (n: number) => formatEur(n);
const day = (iso: string) =>
  new Date(iso).toLocaleDateString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
const dayTime = (iso: string) =>
  new Date(iso).toLocaleString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
/** Importe para el CSV: siempre con dos decimales y coma. */
const csvEur = (n: number) => n.toFixed(2).replace('.', ',');
const CHURN: Record<string, string> = {
  nonpayment: 'Impago',
  price: 'Precio',
  missing_features: 'Le faltaban funciones',
  business_closure: 'Cierre del negocio',
  competitor: 'Competencia',
  other: 'Otro',
};

/** Lo que es impago de una fila (sin lo que está en el banco ni se está cobrando). */
function pendingOf(i: AdminReceivableDto): number {
  return i.kind === 'subscription' ? (i.overdue?.pendingAmount ?? 0) : i.amount;
}

/** Texto de cómo se está cobrando (si se está cobrando). */
function collectingText(i: AdminReceivableDto): string | null {
  switch (i.overdue?.collecting) {
    case 'sepa_bank':
      return 'Adeudo SEPA en el banco (el escalado espera).';
    case 'sepa_awaiting_remittance':
      return 'Domiciliada con el mandato firmado: falta presentar la remesa de este periodo (no es impago).';
    case 'redsys_charging':
      return 'Cobro con la tarjeta guardada sin respuesta del banco.';
    case 'redsys_retrying': {
      const o = i.overdue;
      const attempts = o.redsysAttempts ?? 0;
      const next = o.nextRetryAt
        ? ` El ${attempts > 0 ? `intento ${attempts + 1} de 3` : 'primer intento'} va el ${dayTime(o.nextRetryAt)}.`
        : '';
      return `Tarjeta guardada: el cobro automático aún tiene reintentos por delante.${next}`;
    }
    default:
      return null;
  }
}
const METHOD: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'SEPA',
  redsys: 'Tarjeta (Redsys)',
  manual: 'Manual',
};
const PROVIDERS = [
  { value: 'bank_transfer', label: 'Transferencia' },
  { value: 'cash', label: 'Efectivo' },
  { value: 'paypal', label: 'PayPal' },
  { value: 'other', label: 'Otro' },
];

/**
 * Cobros pendientes de los tenants a TrasterOS: cuotas impagadas (con el
 * escalado automático) y extras de pago manual sin cobrar. Desde aquí se
 * registra el pago, se cobra un extra o se suspende.
 */
export default function ReceivablesPage() {
  const data = useAdminReceivables();
  const [method, setMethod] = useState('all');
  const [kind, setKind] = useState('all');
  const [state, setState] = useState('all');
  const all = data.data?.items;
  const items = useMemo(
    () =>
      (all ?? []).filter(
        (i) =>
          (method === 'all' || i.method === method) &&
          (kind === 'all' || i.kind === kind) &&
          (state === 'all' ||
            (state === 'suspended'
              ? i.tenantStatus === 'suspended'
              : state === 'in_bank'
                ? !!i.overdue?.collecting && i.overdue.collecting !== 'redsys_retrying'
                : i.tenantStatus !== 'suspended' && pendingOf(i) > 0)),
      ),
    [all, method, kind, state],
  );
  if (data.isError) return <AdminError onRetry={() => void data.refetch()} />;
  const filtered = method !== 'all' || kind !== 'all' || state !== 'all';
  // Lo que está en el banco, espera la remesa con el mandato firmado o se está
  // cobrando con la tarjeta guardada no es impago: se lista, pero no suma.
  const owed = items.filter((i) => pendingOf(i) > 0);
  const old = owed.filter((i) => i.days > 15).length;
  const cancelled = data.data?.cancelledWithDebt ?? [];

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cobros pendientes</h1>
        <p className="text-sm text-muted-foreground">
          Cuotas impagadas y extras de pago manual sin cobrar, de más antiguo a más reciente.
          Importes con IVA (lo que se cobra).
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Kpi
          label="Pendiente de cobro"
          value={eur(
            filtered ? owed.reduce((sum, i) => sum + pendingOf(i), 0) : (data.data?.total ?? 0),
          )}
        />
        <Kpi label="Cobros pendientes" value={String(owed.length)} />
        <Kpi label="Con más de 15 días" value={String(old)} warn={old > 0} />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Filter
          value={method}
          onChange={setMethod}
          options={[
            ['all', 'Todas las formas de cobro'],
            ['manual', 'Manual'],
            ['sepa', 'SEPA'],
            ['redsys', 'Tarjeta (Redsys)'],
            ['stripe', 'Stripe'],
          ]}
        />
        <Filter
          value={kind}
          onChange={setKind}
          options={[
            ['all', 'Cuotas y extras'],
            ['subscription', 'Solo cuotas'],
            ['addon', 'Solo extras'],
          ]}
        />
        <Filter
          value={state}
          onChange={setState}
          options={[
            ['all', 'Cualquier estado'],
            ['owed', 'Pendientes'],
            ['in_bank', 'Cobrándose (SEPA o tarjeta)'],
            ['suspended', 'Suspendidos'],
          ]}
        />
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          disabled={items.length === 0}
          onClick={() =>
            downloadCsv('cobros-pendientes.csv', [
              [
                'Tenant',
                'Concepto',
                'Forma de cobro',
                'Importe',
                'Cuotas o meses',
                'Pendiente (impago)',
                'Desde',
                'Días',
                'Estado',
              ],
              ...items.map((i) => [
                i.tenantName,
                i.concept,
                METHOD[i.method] ?? i.method,
                csvEur(i.amount),
                i.periods ?? i.overdue?.periods ?? 1,
                csvEur(pendingOf(i)),
                day(i.since),
                i.days,
                i.overdue?.collecting === 'sepa_bank'
                  ? 'En remesa SEPA'
                  : i.overdue?.collecting === 'sepa_awaiting_remittance'
                    ? 'Esperando remesa SEPA'
                    : i.overdue?.collecting === 'redsys_charging'
                      ? 'Cobrándose con tarjeta'
                      : i.tenantStatus === 'suspended'
                        ? 'Suspendido'
                        : 'Pendiente',
              ]),
            ])
          }
        >
          <Download className="mr-2 size-4" />
          CSV
        </Button>
      </div>

      {data.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : items.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {filtered ? 'Nada con estos filtros.' : 'Nadie debe nada. 🎉'}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {items.map((i) => (
            <ReceivableRow key={`${i.kind}-${i.tenantAddonId ?? i.tenantId}`} item={i} />
          ))}
        </div>
      )}

      {cancelled.length > 0 && (
        <CancelledDebts items={cancelled} total={data.data?.cancelledDebtTotal ?? 0} />
      )}
    </div>
  );
}

/** Bajas con deuda: se fueron debiendo; no cuentan en el pendiente ni se reclaman solas. */
function CancelledDebts({ items, total }: { items: AdminCancelledDebtorDto[]; total: number }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Bajas con deuda · {eur(total)}</CardTitle>
        <p className="text-xs text-muted-foreground">
          Se dieron de baja debiendo. No cuentan en el pendiente y el escalado ya no les escribe.
        </p>
      </CardHeader>
      <CardContent className="space-y-2">
        {items.map((c) => (
          <div
            key={c.tenantId}
            className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm first:border-t-0 first:pt-0"
          >
            <Link href={`/admin/tenants/${c.tenantId}?tab=payments`} className="hover:underline">
              {c.tenantName}
            </Link>
            <span className="text-muted-foreground">
              {eur(c.debt.amount)} ({c.debt.periods} {c.debt.periods === 1 ? 'cuota' : 'cuotas'}{' '}
              desde el {day(c.debt.since)}) · baja
              {c.canceledAt ? ` el ${day(c.canceledAt)}` : ''}
              {c.churnReason ? ` · ${CHURN[c.churnReason] ?? c.churnReason}` : ''}
            </span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function ReceivableRow({ item: i }: { item: AdminReceivableDto }) {
  const ask = useConfirm();
  const qc = useQueryClient();
  const canEdit = useIsSuperadmin();
  const charge = useChargeAddon();
  const suspend = useSuspendTenant();
  const remind = useRemindReceivable();
  const [payOpen, setPayOpen] = useState(false);

  async function run(p: Promise<unknown>, ok: string) {
    try {
      await p;
      toast.success(ok);
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo hacer.');
    }
  }

  async function doSuspend() {
    const res = await ask({
      title: `Suspender ${i.tenantName}`,
      description:
        'Su panel queda en solo lectura, no se cobra a sus inquilinos y su web deja de aceptar reservas hasta que pague.',
      input: { label: 'Motivo' },
      confirmLabel: 'Suspender',
      destructive: true,
    });
    if (!res) return;
    await run(
      suspend.mutateAsync({
        id: i.tenantId,
        input: { reason: res.value || 'Impago', churnReason: 'nonpayment' },
      }),
      'Tenant suspendido.',
    );
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/admin/tenants/${i.tenantId}?tab=payments`}
              className="font-medium hover:underline"
            >
              {i.tenantName}
            </Link>
            {i.tenantStatus === 'suspended' && (
              <Badge variant="destructive">{tenantStatusLabel(i.tenantStatus)}</Badge>
            )}
            <Badge variant="outline">{METHOD[i.method] ?? i.method}</Badge>
          </div>
          <p className="text-sm">
            {i.concept} · <span className="font-semibold">{eur(i.amount)}</span>
            {i.overdue && i.overdue.periods > 1 && (
              <span className="text-muted-foreground">
                {' '}
                ({i.overdue.periods} cuotas
                {i.overdue.periodMonths > 1 ? ' anuales' : ''} de {eur(i.overdue.periodAmount)})
              </span>
            )}
            {i.kind === 'addon' && (i.periods ?? 1) > 1 && (
              <span className="text-muted-foreground"> ({i.periods} meses)</span>
            )}
          </p>
          {i.cancelAt && (
            <p className="text-xs text-muted-foreground">
              Tiene la baja pedida o programada para el {day(i.cancelAt)}.
            </p>
          )}
          <p
            className={`text-xs ${i.days > 15 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
          >
            Desde el {day(i.since)} ({i.days} {i.days === 1 ? 'día' : 'días'})
          </p>
          {i.overdue && (
            <div className="space-y-1 text-xs text-muted-foreground">
              {collectingText(i) && <p>{collectingText(i)}</p>}
              {i.overdue.coupon && (
                <p>
                  Con el cupón {i.overdue.coupon.code}
                  {i.overdue.coupon.remainingPeriods != null
                    ? ` (le quedan ${i.overdue.coupon.remainingPeriods} cuotas con descuento)`
                    : ''}
                  .
                </p>
              )}
              {i.overdue.cardError && (
                <p className="text-red-600 dark:text-red-400">
                  Último cobro con la tarjeta rechazado: {i.overdue.cardError}.
                </p>
              )}
              {i.overdue.sepaBounced && (
                <p className="text-red-600 dark:text-red-400">El último adeudo SEPA se devolvió.</p>
              )}
              {i.tenantStatus === 'suspended' ? (
                <p>Suspendido: el escalado ya no actúa sobre él.</p>
              ) : null}
              {i.overdue.steps.length > 0 && i.tenantStatus !== 'suspended' && (
                <ol className="flex flex-wrap gap-x-3 gap-y-1">
                  {i.overdue.steps.map((s) => (
                    <li key={s.step} className="flex items-center gap-1">
                      {s.doneAt ? (
                        <CheckCircle2 className="size-3.5 text-destructive" />
                      ) : (
                        <Circle className="size-3.5" />
                      )}
                      {s.label} {s.doneAt ? `(${day(s.doneAt)})` : `el ${day(s.date)}`}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {i.kind === 'addon' && i.tenantAddonId ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" disabled={!canEdit || charge.isPending}>
                  Cobrar
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {PROVIDERS.map((p) => (
                  <DropdownMenuItem
                    key={p.value}
                    onSelect={() =>
                      void run(
                        charge.mutateAsync({
                          tenantAddonId: i.tenantAddonId!,
                          provider: p.value,
                          expectedDue: i.nextChargeAt ?? null,
                        }),
                        'Cobro registrado.',
                      )
                    }
                  >
                    {p.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button size="sm" disabled={!canEdit} onClick={() => setPayOpen(true)}>
              Registrar pago
            </Button>
          )}
          {i.kind === 'subscription' && pendingOf(i) > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={!canEdit || remind.isPending}
              onClick={async () => {
                try {
                  const r = await remind.mutateAsync(i.tenantId);
                  toast.success(
                    r.recipients > 0
                      ? `Recordatorio enviado a ${r.recipients} ${r.recipients === 1 ? 'dirección' : 'direcciones'}.`
                      : 'No tiene a quién enviarlo: falta un email de facturación o un propietario verificado.',
                  );
                } catch (err) {
                  toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
                }
              }}
            >
              Enviar recordatorio
            </Button>
          )}
          {i.kind === 'subscription' && (
            // Promesa de pago (área impago): «no reclamar hasta el día X».
            <PaymentPromiseButton
              tenantId={i.tenantId}
              tenantName={i.tenantName}
              promise={i.promise ?? null}
            />
          )}
          {i.kind === 'subscription' && i.tenantStatus !== 'suspended' && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void doSuspend()}
              disabled={!canEdit}
            >
              Suspender
            </Button>
          )}
          {!canEdit && (
            <p className="w-full text-xs text-muted-foreground sm:text-right">
              Solo un superadmin puede cobrar, recordar o suspender. Pide la acción desde la ficha
              del tenant («Pedir aprobación»).
            </p>
          )}
        </div>
      </CardContent>
      {/* El diálogo (y sus consultas) solo se monta al abrirlo. */}
      {i.kind === 'subscription' && payOpen && (
        <AddManualPaymentDialog
          tenantId={i.tenantId}
          open={payOpen}
          onClose={() => {
            setPayOpen(false);
            void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
          }}
          defaultAmount={i.amount}
          {...(i.overdue ? { periodAmount: i.overdue.periodAmount } : {})}
        />
      )}
    </Card>
  );
}

function Filter({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (v: string) => void;
  options: [string, string][];
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-9 w-auto min-w-[10rem]">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([v, l]) => (
          <SelectItem key={v} value={v}>
            {l}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Kpi({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-normal text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className={`text-2xl font-semibold ${warn ? 'text-red-600 dark:text-red-400' : ''}`}>
          {value}
        </p>
      </CardContent>
    </Card>
  );
}
