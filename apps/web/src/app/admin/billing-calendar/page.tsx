'use client';

import { ADMIN_CALENDAR_STATE_GROUP } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';

import type { AdminCalendarChargeDto, AdminChargeMethod } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { grossAndRefundedText } from '@/lib/admin/cash';
import { useAdminBillingCalendar } from '@/lib/admin/hooks';
import { formatEur } from '@/lib/format';

const MADRID = 'Europe/Madrid';
const METHOD: Record<AdminChargeMethod, string> = {
  stripe: 'Stripe',
  sepa: 'SEPA',
  redsys: 'Tarjeta (Redsys)',
  manual: 'Manual',
};
const METHODS = ['stripe', 'sepa', 'redsys', 'manual'] as const;

const MUTED = 'bg-muted text-foreground';
const AMBER = 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300';
const BLUE = 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300';
const GREEN = 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300';
const RED = 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300';
const VIOLET = 'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300';

const STATE: Record<AdminCalendarChargeDto['state'], { label: string; className: string }> = {
  scheduled: { label: 'Previsto', className: MUTED },
  trial_end: { label: 'Fin de prueba', className: VIOLET },
  pending_remittance: { label: 'Pendiente de remesa', className: BLUE },
  in_remittance: { label: 'En remesa', className: BLUE },
  charging: { label: 'Cobrándose', className: BLUE },
  retry: { label: 'Cobro automático', className: AMBER },
  overdue: { label: 'Vencido', className: RED },
  cancelling: { label: 'Baja prevista', className: MUTED },
  paid: { label: 'Cobrado', className: GREEN },
  refunded: { label: 'Devuelto', className: RED },
  failed: { label: 'Fallido', className: RED },
  bounced: { label: 'Devuelto', className: RED },
};
const RANGES = [30, 60, 90] as const;
const PAST_RANGES = [7, 14, 30] as const;

/** Día del calendario en hora de España («2026-12-03»), sea cual sea la zona del navegador. */
function madridYmd(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: MADRID,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

/** Lunes (en hora de España) de la semana de una fecha: clave para agrupar. */
function weekStart(iso: string): string {
  const d = new Date(`${madridYmd(iso)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

function dayLabel(iso: string, withMonth = false): string {
  return new Date(iso).toLocaleDateString('es-ES', {
    timeZone: MADRID,
    ...(withMonth
      ? { day: 'numeric' as const, month: 'short' as const }
      : { weekday: 'short' as const, day: 'numeric' as const }),
  });
}

function stateLabel(c: AdminCalendarChargeDto): string {
  if (c.state === 'retry' && c.attempt && c.attempt > 1) return `Reintento ${c.attempt}/3`;
  return STATE[c.state].label;
}

/** Lo que se pinta en la columna de importe (lo devuelto, en negativo). */
function signedAmount(c: AdminCalendarChargeDto): number {
  return c.state === 'refunded' || c.state === 'bounced' ? -c.amount : c.amount;
}

export default function BillingCalendarPage() {
  return (
    <Suspense fallback={null}>
      <BillingCalendar />
    </Suspense>
  );
}

/**
 * Calendario de cobros a los tenants. Arriba, lo vencido y lo que ya tocaba
 * cobrar; debajo, por semanas (en hora de España), lo previsto en los próximos
 * días (cada cuota repetida cada mes o cada año, con su cupón, sin las bajas
 * previstas), lo que está en una remesa SEPA en su fecha de cargo, los cobros
 * automáticos con tarjeta el día que los hará la tarea diaria, y lo cobrado,
 * devuelto o fallido de los últimos días. «Previsto 30 días» es la misma cifra
 * que «Próximos 30 días» de la previsión de Finanzas, y «Vencido», la de
 * «Cobros pendientes».
 */
function BillingCalendar() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const pastParam = Number(params.get('pastDays'));
  const pastDays = (PAST_RANGES as readonly number[]).includes(pastParam) ? pastParam : 14;
  const [days, setDays] = useState<(typeof RANGES)[number]>(60);
  const cal = useAdminBillingCalendar(days, pastDays);
  const [method, setMethod] = useState<AdminChargeMethod | null>(null);
  const data = cal.data;
  const ready = !!data && !cal.isPlaceholderData;

  const { pending, weeks } = useMemo(() => {
    const now = Date.now();
    const pendingRows: AdminCalendarChargeDto[] = [];
    const groups = new Map<string, AdminCalendarChargeDto[]>();
    for (const c of data?.charges ?? []) {
      if (method && c.method !== method) continue;
      const group = ADMIN_CALENDAR_STATE_GROUP[c.state];
      // Lo que ya tocaba y sigue sin cobrar va arriba, aunque sea antiguo.
      if (group !== 'past' && group !== 'info' && new Date(c.date).getTime() < now) {
        pendingRows.push(c);
        continue;
      }
      const k = weekStart(c.date);
      groups.set(k, [...(groups.get(k) ?? []), c]);
    }
    return {
      pending: pendingRows,
      weeks: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)),
    };
  }, [data, method]);

  const setPast = (n: number) => {
    const next = new URLSearchParams(params.toString());
    if (n === 14) next.delete('pastDays');
    else next.set('pastDays', String(n));
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname);
  };

  if (cal.isError) return <AdminError onRetry={() => void cal.refetch()} />;
  const kpi = (n: number | undefined) => (ready && n != null ? formatEur(n) : '—');

  return (
    <div className="space-y-4 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Calendario de cobros</h1>
          <p className="text-sm text-muted-foreground">
            Lo que se cobrará a los tenants, lo vencido y lo cobrado en los últimos {pastDays} días
            {data ? ` (importes ${data.pricesIncludeVat ? 'con IVA incluido' : 'con IVA'})` : ''}.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {cal.isFetching && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
          <Segmented
            options={RANGES.map((r) => ({ value: r, label: `${r} días` }))}
            value={days}
            onChange={(v) => setDays(v as (typeof RANGES)[number])}
            label="Días por delante"
          />
          <Segmented
            options={PAST_RANGES.map((r) => ({ value: r, label: `Últimos ${r}` }))}
            value={pastDays}
            onChange={setPast}
            label="Días pasados"
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi
          label={`Previsto ${days} días`}
          value={kpi(data?.totals.expected)}
          hint="Cuotas y extras por cobrar"
        />
        <Kpi
          label="Cobrándose"
          value={kpi(data?.totals.collecting)}
          hint="En una remesa SEPA o con la tarjeta"
        />
        <Kpi
          label="Vencido sin cobrar"
          value={kpi(data?.totals.overdue)}
          hint="Lo mismo que Cobros pendientes"
          href="/admin/receivables"
          warn={ready && (data?.totals.overdue ?? 0) > 0}
        />
        <Kpi
          label={`Cobrado neto ${pastDays} días`}
          value={kpi(data?.totals.collected)}
          hint={
            ready && data
              ? grossAndRefundedText(data.totals.collectedGross, data.totals.refunded)
              : 'Lo cobrado menos lo devuelto'
          }
        />
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Forma de cobro">
        <MethodChip active={method === null} onClick={() => setMethod(null)} label="Todas" />
        {METHODS.map((m) => (
          <MethodChip
            key={m}
            active={method === m}
            onClick={() => setMethod(method === m ? null : m)}
            label={METHOD[m]}
            amount={ready ? data?.scheduledByMethod[m] : undefined}
          />
        ))}
      </div>

      {!data ? (
        <div className="flex justify-center py-12">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : pending.length === 0 && weeks.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted-foreground">
            {method
              ? 'No hay cobros de esta forma en el periodo.'
              : 'No hay cobros en este periodo.'}
          </CardContent>
        </Card>
      ) : (
        <>
          {pending.length > 0 && (
            <Card className="border-red-200 dark:border-red-900">
              <CardHeader className="pb-2">
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>Hasta hoy, sin cobrar</span>
                  <span className="font-normal text-muted-foreground">
                    {formatEur(pending.reduce((s, c) => s + c.amount, 0))}
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <ChargeList list={pending} withMonth />
              </CardContent>
            </Card>
          )}
          {weeks.map(([week, list]) => {
            const expected = list
              .filter((c) => ADMIN_CALENDAR_STATE_GROUP[c.state] === 'expected')
              .reduce((s, c) => s + c.amount, 0);
            const collected = list
              .filter((c) => ['paid', 'refunded', 'bounced'].includes(c.state))
              .reduce((s, c) => s + signedAmount(c), 0);
            const hasCollected = list.some((c) => c.state === 'paid');
            return (
              <Card key={week}>
                <CardHeader className="pb-2">
                  <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span>
                      Semana del{' '}
                      {new Date(`${week}T12:00:00Z`).toLocaleDateString('es-ES', {
                        day: 'numeric',
                        month: 'long',
                        timeZone: 'UTC',
                      })}
                    </span>
                    <span className="flex flex-wrap gap-x-3 font-normal text-muted-foreground">
                      {expected > 0 && <span>Previsto {formatEur(expected)}</span>}
                      {hasCollected && <span>Cobrado {formatEur(collected)}</span>}
                    </span>
                  </CardTitle>
                </CardHeader>
                <CardContent className="p-0">
                  <ChargeList list={list} />
                </CardContent>
              </Card>
            );
          })}
        </>
      )}
    </div>
  );
}

function ChargeList({
  list,
  withMonth = false,
}: {
  list: AdminCalendarChargeDto[];
  withMonth?: boolean;
}) {
  return (
    <ul className="divide-y">
      {list.map((c, i) => {
        const signed = signedAmount(c);
        return (
          <li key={`${c.tenantId}-${c.state}-${c.date}-${i}`} className="px-4 py-2.5 text-sm">
            <div className="flex items-start gap-3">
              <span className="w-14 shrink-0 pt-0.5 text-xs text-muted-foreground sm:w-20">
                {dayLabel(c.date, withMonth)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <Link
                    href={`/admin/tenants/${c.tenantId}?tab=payments`}
                    className="min-w-0 truncate font-medium hover:underline"
                    title={c.tenantName}
                  >
                    {c.tenantName}
                  </Link>
                  <span
                    className={`shrink-0 tabular-nums ${
                      c.state === 'cancelling'
                        ? 'text-muted-foreground line-through'
                        : signed < 0
                          ? 'text-red-700 dark:text-red-400'
                          : ''
                    }`}
                  >
                    {formatEur(signed)}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className={`rounded px-1.5 py-0.5 ${STATE[c.state].className}`}>
                    {stateLabel(c)}
                  </span>
                  <span>{METHOD[c.method] ?? c.method}</span>
                  <span className="min-w-0 break-words">{c.concept}</span>
                </div>
                {c.detail && <p className="mt-0.5 text-xs text-muted-foreground">{c.detail}</p>}
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function Segmented({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: number; label: string }[];
  value: number;
  onChange: (v: number) => void;
  label: string;
}) {
  return (
    <div className="flex gap-1 rounded-md border p-1" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`rounded px-3 py-1 text-sm ${value === o.value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function MethodChip({
  active,
  onClick,
  label,
  amount,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  amount?: number | undefined;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full border px-3 py-1 text-sm ${active ? 'border-primary bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-accent'}`}
    >
      {label}
      {amount != null && amount > 0 && (
        <span className="ml-1.5 tabular-nums">{formatEur(amount)}</span>
      )}
    </button>
  );
}

function Kpi({
  label,
  value,
  hint,
  href,
  warn = false,
}: {
  label: string;
  value: string;
  hint: string;
  href?: string;
  warn?: boolean;
}) {
  const body = (
    <Card className={`h-full ${href ? 'hover:bg-accent/50' : ''}`}>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-normal text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p
          className={`text-xl font-semibold tabular-nums ${warn ? 'text-red-700 dark:text-red-400' : ''}`}
        >
          {value}
        </p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </CardContent>
    </Card>
  );
  return href ? (
    <Link href={href} className="block">
      {body}
    </Link>
  ) : (
    body
  );
}
