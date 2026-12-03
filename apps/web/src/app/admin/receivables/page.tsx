'use client';

import {
  RECEIVABLE_AGING_BUCKETS,
  RECEIVABLE_AGING_LABELS,
  receivableAgingBucket,
  type ReceivableAgingBucket,
} from '@storageos/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Download,
  Loader2,
  Mail,
  MessageCircle,
  Phone,
  Search,
} from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import type {
  AdminCancelledDebtorDto,
  AdminReceivableDto,
  AdminReceivableTenantDto,
} from '@storageos/shared';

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
import { Input } from '@/components/ui/input';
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
const COLLECTING: Record<string, string> = {
  sepa_bank: 'Adeudo SEPA en el banco',
  sepa_awaiting_remittance: 'Esperando remesa SEPA',
  redsys_charging: 'Cobrándose con tarjeta',
  redsys_unanswered: 'Cobro sin respuesta',
  redsys_retrying: 'Reintentando con tarjeta',
};

/** Lo que es impago de una línea (sin lo que está en el banco ni se está cobrando). */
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
      return 'Cobro con la tarjeta guardada esperando la respuesta del banco.';
    case 'redsys_unanswered':
      return 'Cobro con la tarjeta guardada sin respuesta del banco desde hace más de 48 h: compruébalo en el panel del banco y resuélvelo en «Hoy» (no cuenta como impago).';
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

/** Estado de una fila para el filtro y el CSV. */
function stateOf(t: AdminReceivableTenantDto): string {
  if (t.tenantStatus === 'suspended') return 'Suspendido';
  if (t.promise) return `Promesa de pago hasta el ${day(t.promise.until)}`;
  if (t.collecting && t.collecting !== 'redsys_retrying' && t.pendingAmount === 0)
    return COLLECTING[t.collecting] ?? 'Cobrándose';
  return 'Pendiente';
}

type StateFilter = 'all' | 'owed' | 'collecting' | 'suspended' | 'cancel' | 'promise';

/**
 * Cobros pendientes de los tenants a TrasterOS, una fila por tenant: la cuota
 * impagada y los extras de pago manual sin cobrar, con el contacto del
 * propietario, el último recordatorio, el escalado y los tramos de antigüedad.
 * Desde aquí se registra el pago (marcando las cuotas), se cobra un extra, se
 * recuerda o se suspende.
 */
export default function ReceivablesPage() {
  const data = useAdminReceivables();
  const [method, setMethod] = useState('all');
  const [kind, setKind] = useState('all');
  const [state, setState] = useState<StateFilter>('all');
  const [bucket, setBucket] = useState<ReceivableAgingBucket | 'all'>('all');
  const [search, setSearch] = useState('');
  const all = data.data?.tenants;
  const tenants = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (all ?? []).filter((t) => {
      if (method !== 'all' && t.method !== method) return false;
      if (kind !== 'all' && !t.items.some((i) => i.kind === kind)) return false;
      if (
        bucket !== 'all' &&
        (t.tenantStatus === 'suspended' || receivableAgingBucket(t.days) !== bucket)
      )
        return false;
      if (
        q &&
        !t.tenantName.toLowerCase().includes(q) &&
        !(t.contact.email ?? '').toLowerCase().includes(q)
      )
        return false;
      switch (state) {
        case 'owed':
          return t.tenantStatus !== 'suspended' && t.pendingAmount > 0;
        case 'collecting':
          return !!t.collecting && t.collecting !== 'redsys_retrying';
        case 'suspended':
          return t.tenantStatus === 'suspended';
        case 'cancel':
          return !!t.cancelAt;
        case 'promise':
          return !!t.promise;
        default:
          return true;
      }
    });
  }, [all, method, kind, state, bucket, search]);

  if (data.isError) return <AdminError onRetry={() => void data.refetch()} />;
  const filtered =
    method !== 'all' || kind !== 'all' || state !== 'all' || bucket !== 'all' || !!search.trim();
  const active = tenants.filter((t) => t.tenantStatus !== 'suspended');
  const owedActive = active.filter((t) => t.pendingAmount > 0);
  const pendingShown = filtered
    ? round2(owedActive.reduce((s, t) => s + t.pendingAmount, 0))
    : (data.data?.activeTotal ?? 0);
  const old = owedActive.filter((t) => t.days > 30).length;
  const suspendedTotal = data.data?.suspendedTotal ?? 0;
  const aging = data.data?.aging;
  const cancelled = data.data?.cancelledWithDebt ?? [];

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Cobros pendientes</h1>
        <p className="text-sm text-muted-foreground">
          Una fila por tenant con su cuota y sus extras, de más antiguo a más reciente. Importes con
          IVA (lo que se cobra).
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Kpi label="Pendiente de cobro" value={eur(pendingShown)} hint="Sin los suspendidos" />
        <Kpi label="Tenants que deben" value={String(owedActive.length)} />
        <Kpi label="Con más de 30 días" value={String(old)} warn={old > 0} />
        <Kpi
          label="Suspendidos (aparte)"
          value={eur(suspendedTotal)}
          hint={
            data.data
              ? `Con ellos: ${eur(round2((data.data.activeTotal ?? 0) + suspendedTotal))}`
              : undefined
          }
        />
      </div>

      {aging ? (
        <Card>
          <CardContent className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-4">
            {RECEIVABLE_AGING_BUCKETS.map((b) => (
              <button
                key={b}
                type="button"
                aria-pressed={bucket === b}
                onClick={() => setBucket(bucket === b ? 'all' : b)}
                className={`rounded-md border p-2 text-left transition-colors hover:bg-muted/50 ${
                  bucket === b ? 'border-primary bg-primary/5' : ''
                }`}
              >
                <span className="block text-xs text-muted-foreground">
                  {RECEIVABLE_AGING_LABELS[b]}
                </span>
                <span
                  className={`block text-lg font-semibold tabular-nums ${
                    b === '90_plus' && aging[b].amount > 0 ? 'text-red-600 dark:text-red-400' : ''
                  }`}
                >
                  {eur(aging[b].amount)}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {aging[b].count} {aging[b].count === 1 ? 'cuota o mes' : 'cuotas o meses'}
                </span>
              </button>
            ))}
            <p className="col-span-2 text-xs text-muted-foreground sm:col-span-4">
              Cada cuota y cada mes de un extra cuenta por su fecha. Sin los suspendidos ni lo que
              se está cobrando. Pulsa un tramo para ver los tenants cuya deuda más antigua cae ahí.
            </p>
          </CardContent>
        </Card>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-56">
          <Search className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar tenant o email"
            className="h-9 pl-8"
            aria-label="Buscar tenant o email"
          />
        </div>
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
            ['subscription', 'Con cuota'],
            ['addon', 'Con extras'],
          ]}
        />
        <Filter
          value={state}
          onChange={(v) => setState(v as StateFilter)}
          options={[
            ['all', 'Cualquier estado'],
            ['owed', 'Pendientes'],
            ['collecting', 'Cobrándose (SEPA o tarjeta)'],
            ['promise', 'Con promesa de pago'],
            ['cancel', 'Con la baja pedida'],
            ['suspended', 'Suspendidos'],
          ]}
        />
        <Button
          variant="outline"
          size="sm"
          className="sm:ml-auto"
          disabled={tenants.length === 0}
          onClick={() => exportCsv(tenants)}
        >
          <Download className="mr-2 size-4" />
          CSV
        </Button>
      </div>

      {data.isLoading ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : tenants.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {filtered ? 'Nada con estos filtros.' : 'Nadie debe nada. 🎉'}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {tenants.map((t) => (
            <TenantRow key={t.tenantId} row={t} />
          ))}
        </div>
      )}

      {cancelled.length > 0 && (
        <CancelledDebts items={cancelled} total={data.data?.cancelledDebtTotal ?? 0} />
      )}
    </div>
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** CSV con todo: una línea por cuota o extra, con los datos del tenant. */
function exportCsv(tenants: AdminReceivableTenantDto[]) {
  downloadCsv('cobros-pendientes.csv', [
    [
      'Tenant',
      'Estado del tenant',
      'Forma de cobro',
      'Propietario',
      'Email',
      'Teléfono',
      'Email de facturación',
      'Concepto',
      'Importe',
      'Cuotas o meses',
      'Pendiente (impago)',
      'Desde',
      'Días',
      'Tramo',
      'Estado',
      'Último recordatorio',
      'Escalado',
      'Baja pedida',
      'Sin mandato SEPA',
      'Promesa de pago',
    ],
    ...tenants.flatMap((t) =>
      t.items.map((i) => [
        t.tenantName,
        tenantStatusLabel(t.tenantStatus),
        METHOD[i.method] ?? i.method,
        t.contact.ownerName ?? '',
        t.contact.email ?? '',
        t.contact.phone ?? '',
        t.contact.billingEmail ?? '',
        i.concept,
        csvEur(i.amount),
        i.periods ?? i.overdue?.periods ?? 1,
        csvEur(pendingOf(i)),
        day(i.since),
        i.days,
        t.tenantStatus === 'suspended'
          ? 'Suspendido'
          : RECEIVABLE_AGING_LABELS[receivableAgingBucket(i.days)],
        i.kind === 'subscription' && i.overdue?.collecting
          ? (COLLECTING[i.overdue.collecting] ?? 'Cobrándose')
          : stateOf(t),
        t.lastReminder ? `${t.lastReminder.label} (${dayTime(t.lastReminder.at)})` : '',
        t.dunningStep
          ? `${t.dunningStep.label} ${t.dunningStep.done ? 'hecho el' : 'el'} ${day(t.dunningStep.date)}`
          : '',
        t.cancelAt ? day(t.cancelAt) : '',
        t.noMandate ? 'Sí' : '',
        t.promise ? day(t.promise.until) : '',
      ]),
    ),
  ]);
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

/** Una fila por tenant: resumen, contacto y marcas; al desplegar, cada cuota y extra. */
function TenantRow({ row: t }: { row: AdminReceivableTenantDto }) {
  const ask = useConfirm();
  const qc = useQueryClient();
  const canEdit = useIsSuperadmin();
  const suspend = useSuspendTenant();
  const remind = useRemindReceivable();
  const [open, setOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const sub = t.items.find((i) => i.kind === 'subscription') ?? null;
  const suspended = t.tenantStatus === 'suspended';
  const bodyId = `receivable-${t.tenantId}`;

  async function doSuspend() {
    const res = await ask({
      title: `Suspender ${t.tenantName}`,
      description:
        'Su panel queda en solo lectura, no se cobra a sus inquilinos y su web deja de aceptar reservas hasta que pague.',
      input: { label: 'Motivo' },
      confirmLabel: 'Suspender',
      destructive: true,
    });
    if (!res) return;
    try {
      await suspend.mutateAsync({
        id: t.tenantId,
        input: { reason: res.value || 'Impago', churnReason: 'nonpayment' },
      });
      toast.success('Tenant suspendido.');
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo suspender.');
    }
  }

  async function doRemind() {
    try {
      const r = await remind.mutateAsync(t.tenantId);
      toast.success(
        r.recipients > 0
          ? `Recordatorio enviado a ${r.recipients} ${r.recipients === 1 ? 'dirección' : 'direcciones'}.`
          : 'No tiene a quién enviarlo: falta un email de facturación o un propietario verificado.',
      );
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo enviar.');
    }
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={bodyId}
                aria-label={open ? 'Ocultar el detalle' : 'Ver el detalle'}
                onClick={() => setOpen((v) => !v)}
                className="rounded p-0.5 text-muted-foreground hover:bg-muted"
              >
                {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
              </button>
              <Link
                href={`/admin/tenants/${t.tenantId}?tab=payments`}
                className="font-medium hover:underline"
              >
                {t.tenantName}
              </Link>
              {suspended && (
                <Badge variant="destructive">{tenantStatusLabel(t.tenantStatus)}</Badge>
              )}
              <Badge variant="outline">{METHOD[t.method] ?? t.method}</Badge>
              {t.promise ? (
                <Badge
                  title={t.promise.reason}
                  className="bg-sky-100 text-sky-800 hover:bg-sky-100 dark:bg-sky-950 dark:text-sky-300"
                >
                  Promesa de pago hasta el {day(t.promise.until)}
                </Badge>
              ) : null}
              {t.cancelAt ? (
                <Badge variant="secondary">Baja pedida · {day(t.cancelAt)}</Badge>
              ) : null}
              {t.noMandate ? (
                <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300">
                  Sin mandato SEPA
                </Badge>
              ) : null}
              {t.collecting === 'redsys_unanswered' ? (
                <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300">
                  Cobro sin respuesta · resuélvelo en «Hoy»
                </Badge>
              ) : t.collecting && t.collecting !== 'redsys_retrying' ? (
                <Badge variant="secondary">Cobro en curso · {COLLECTING[t.collecting]}</Badge>
              ) : null}
            </div>
            <p className="text-sm">
              <span className="font-semibold">{eur(t.amount)}</span>
              {t.pendingAmount !== t.amount ? (
                <span className="text-muted-foreground"> (impago {eur(t.pendingAmount)})</span>
              ) : null}{' '}
              <span className="text-muted-foreground">
                ·{' '}
                {t.items
                  .map((i) =>
                    i.kind === 'subscription'
                      ? `${i.overdue?.periods ?? 1} ${(i.overdue?.periods ?? 1) === 1 ? 'cuota' : 'cuotas'}`
                      : `${i.concept.replace(/^Extra /, '')} ${i.periods ?? 1} ${(i.periods ?? 1) === 1 ? 'mes' : 'meses'}`,
                  )
                  .join(' + ')}
              </span>
            </p>
            <p
              className={`text-xs ${t.days > 30 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}
            >
              Desde el {day(t.since)} ({t.days} {t.days === 1 ? 'día' : 'días'})
            </p>
            <Contact row={t} />
            <p className="text-xs text-muted-foreground">
              {t.lastReminder
                ? `Último recordatorio: ${t.lastReminder.label.toLowerCase()} el ${dayTime(t.lastReminder.at)}.`
                : 'Sin recordatorios enviados.'}
              {t.dunningStep && !suspended
                ? ` Escalado: ${t.dunningStep.label.toLowerCase()} ${t.dunningStep.done ? 'hecho el' : 'el'} ${day(t.dunningStep.date)}.`
                : ''}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button size="sm" disabled={!canEdit} onClick={() => setPayOpen(true)}>
              Registrar pago
            </Button>
            {sub && pendingOf(sub) > 0 && !t.promise ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit || remind.isPending}
                onClick={() => void doRemind()}
              >
                Enviar recordatorio
              </Button>
            ) : null}
            {/* Promesa de pago (Recordatorios de impago): «no reclamar hasta el día X». */}
            {t.promise || t.pendingAmount > 0 ? (
              <PaymentPromiseButton
                tenantId={t.tenantId}
                tenantName={t.tenantName}
                promise={t.promise}
              />
            ) : null}
            {sub && !suspended ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void doSuspend()}
                disabled={!canEdit}
              >
                Suspender
              </Button>
            ) : null}
            {!canEdit && (
              <p className="w-full text-xs text-muted-foreground sm:text-right">
                Solo un superadmin puede cobrar, recordar o suspender. Pide la acción desde la ficha
                del tenant («Pedir aprobación»).
              </p>
            )}
          </div>
        </div>
        {open ? (
          <div id={bodyId} className="space-y-2 border-t pt-3">
            {t.items.map((i) => (
              <ItemLine
                key={`${i.kind}-${i.tenantAddonId ?? i.tenantId}`}
                item={i}
                suspended={suspended}
              />
            ))}
          </div>
        ) : null}
      </CardContent>
      {/* El diálogo (y sus consultas) solo se monta al abrirlo. */}
      {payOpen && (
        <AddManualPaymentDialog
          tenantId={t.tenantId}
          open={payOpen}
          onClose={() => {
            setPayOpen(false);
            void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
          }}
          defaultAmount={sub?.amount ?? t.amount}
          {...(sub?.overdue ? { periodAmount: sub.overdue.periodAmount } : {})}
        />
      )}
    </Card>
  );
}

/** Email, teléfono y WhatsApp del propietario. */
function Contact({ row: t }: { row: AdminReceivableTenantDto }) {
  const c = t.contact;
  if (!c.email && !c.phone && !c.billingEmail) {
    return <p className="text-xs text-muted-foreground">Sin datos de contacto.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {c.ownerName ? <span>{c.ownerName}</span> : null}
      {c.email ? (
        <a href={`mailto:${c.email}`} className="inline-flex items-center gap-1 hover:underline">
          <Mail className="size-3.5" />
          {c.email}
        </a>
      ) : null}
      {c.phone ? (
        <a
          href={`tel:${c.phone.replace(/[^\d+]/g, '')}`}
          className="inline-flex items-center gap-1 hover:underline"
        >
          <Phone className="size-3.5" />
          {c.phone}
        </a>
      ) : null}
      {c.whatsapp ? (
        <a
          href={`https://wa.me/${c.whatsapp}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-emerald-700 hover:underline dark:text-emerald-400"
        >
          <MessageCircle className="size-3.5" />
          WhatsApp
        </a>
      ) : null}
      {c.billingEmail ? (
        <a href={`mailto:${c.billingEmail}`} className="hover:underline">
          Facturación: {c.billingEmail}
        </a>
      ) : null}
    </div>
  );
}

/** Una cuota o un extra de la fila, con su detalle y (los extras) «Cobrar un mes». */
function ItemLine({ item: i, suspended }: { item: AdminReceivableDto; suspended: boolean }) {
  const qc = useQueryClient();
  const canEdit = useIsSuperadmin();
  const charge = useChargeAddon();

  async function run(p: Promise<unknown>, ok: string) {
    try {
      await p;
      toast.success(ok);
      void qc.invalidateQueries({ queryKey: ['admin', 'billing'] });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo hacer.');
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md bg-muted/30 p-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 space-y-1 text-sm">
        <p>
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
        <p className="text-xs text-muted-foreground">
          Desde el {day(i.since)} ({i.days} {i.days === 1 ? 'día' : 'días'})
        </p>
        {i.overdue && (
          <div className="space-y-1 text-xs text-muted-foreground">
            {i.overdue.installments.length > 1 ? (
              <p>
                Cuotas:{' '}
                {i.overdue.installments
                  .map((x) => `${day(x.date)} ${eur(x.amount)}${x.inBank ? ' (en el banco)' : ''}`)
                  .join(' · ')}
              </p>
            ) : null}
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
            {suspended ? <p>Suspendido: el escalado ya no actúa sobre él.</p> : null}
            {i.overdue.steps.length > 0 && !suspended && (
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
      {i.kind === 'addon' && i.tenantAddonId ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={!canEdit || charge.isPending}>
              Cobrar un mes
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
      ) : null}
    </div>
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
      <SelectTrigger className="h-9 w-full min-w-[10rem] sm:w-auto">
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

function Kpi({
  label,
  value,
  warn,
  hint,
}: {
  label: string;
  value: string;
  warn?: boolean;
  hint?: string | undefined;
}) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-normal text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className={`text-2xl font-semibold ${warn ? 'text-red-600 dark:text-red-400' : ''}`}>
          {value}
        </p>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </CardContent>
    </Card>
  );
}
