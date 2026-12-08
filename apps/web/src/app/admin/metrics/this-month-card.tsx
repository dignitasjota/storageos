'use client';

import { ADMIN_CHARGE_METHOD_LABELS, type AdminThisMonthDto } from '@storageos/shared';
import { ArrowRight, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { refundedText } from '@/lib/admin/cash';
import { useThisMonth } from '@/lib/admin/metrics-insights-hooks';
import { formatEur, formatPct, plural } from '@/lib/format';

type Vat = 'with' | 'without';

/**
 * Partes de la barra: cobrado (bruto), en curso y pendiente (lo vencido de antes
 * va aparte). Suman lo esperado.
 */
const SEGMENTS = [
  { key: 'collected', label: 'Cobrado', className: 'bg-primary' },
  { key: 'inProgress', label: 'En curso', className: 'bg-primary/45' },
  { key: 'pending', label: 'Pendiente', className: 'bg-muted-foreground/25' },
] as const;

/**
 * «Este mes» en la portada de Métricas: lo que toca cobrar a los tenants en el
 * mes natural en curso, lo cobrado, lo que está en curso y lo pendiente, con lo
 * vencido de meses anteriores aparte y el desglose por forma de cobro.
 *
 * Regla de la cuenta (la misma «cobrado» de todo el panel, `platform-cash.ts`):
 *   esperado     = cobrado bruto + en curso + pendiente
 *   cobrado neto = cobrado bruto − devuelto este mes
 * Lo devuelto va en su propia línea y no resta de lo esperado: puede ser de un
 * cobro de otro mes, y si la cuota vuelve a deberse aparece como pendiente.
 * Cuadra con «Cobros pendientes» (vencido) y con el Calendario de cobros y la
 * caja del mes de Finanzas (cobrado, devuelto y neto).
 */
export function ThisMonthCard() {
  const [vat, setVat] = useState<Vat>('with');
  const q = useThisMonth(vat);
  const d = q.data;
  const vatText = vat === 'with' ? 'con IVA' : 'sin IVA';

  return (
    <Card className="min-w-0">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="text-base">Este mes{d ? `: ${d.label}` : ''}</CardTitle>
            <p className="text-xs text-muted-foreground">
              Cuotas y extras que tocan este mes a los tenants que pagan ({vatText}), sin cuentas
              exentas ni dadas de baja. Lo vencido de meses anteriores va aparte.
            </p>
          </div>
          <div
            className="inline-flex shrink-0 rounded-md border p-0.5"
            role="group"
            aria-label="IVA"
          >
            {(
              [
                ['with', 'Con IVA'],
                ['without', 'Sin IVA'],
              ] as const
            ).map(([key, label]) => (
              <Button
                key={key}
                size="sm"
                variant={vat === key ? 'secondary' : 'ghost'}
                className="h-8 px-3"
                aria-pressed={vat === key}
                onClick={() => setVat(key)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {q.isError && !d ? (
          <AdminError onRetry={() => void q.refetch()} />
        ) : q.isLoading || !d ? (
          <div className="flex justify-center py-6">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <ThisMonthBody d={d} />
        )}
      </CardContent>
    </Card>
  );
}

function ThisMonthBody({ d }: { d: AdminThisMonthDto }) {
  const inProgress = d.inRemittance + d.charging;
  const values = { collected: d.collectedGross, inProgress, pending: d.pending };
  const methods = d.byMethod.filter((m) => m.expected > 0 || m.refunded > 0);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Figure label="Esperado" value={formatEur(d.expected)} strong />
        <Figure
          label="Cobrado"
          value={formatEur(d.collectedGross)}
          hint={plural(d.collectedCount, 'pago', 'pagos')}
        />
        <Figure
          label="En curso"
          value={formatEur(inProgress)}
          hint={
            d.charging > 0
              ? `Remesa ${formatEur(d.inRemittance)} · tarjeta ${formatEur(d.charging)}`
              : d.inRemittance > 0
                ? `En una remesa SEPA (${plural(d.inRemittanceTenants, 'tenant', 'tenants')})`
                : 'Nada en una remesa'
          }
        />
        <Figure
          label="Pendiente"
          value={formatEur(d.pending)}
          hint={
            d.pendingOverdue > 0
              ? `${plural(d.pendingTenants, 'tenant', 'tenants')} · ${formatEur(d.pendingOverdue)} ya vencido`
              : plural(d.pendingTenants, 'tenant', 'tenants')
          }
        />
        <Figure
          label="Vencido de meses anteriores"
          value={formatEur(d.overdue)}
          hint={d.overdue > 0 ? plural(d.overdueTenants, 'tenant', 'tenants') : 'Nada atrasado'}
          warn={d.overdue > 0}
          className="col-span-2 lg:col-span-1"
        />
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
          <span>
            {d.collectedPct === null
              ? 'Nada que cobrar este mes'
              : `${formatPct(d.collectedPct, 0)} cobrado`}
          </span>
          <span className="tabular-nums text-muted-foreground">
            {formatEur(d.collectedGross)} de {formatEur(d.expected)}
          </span>
        </div>
        <Meter values={values} total={d.expected} label="Cobrado frente a lo esperado" />
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {SEGMENTS.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span className={`size-2.5 rounded-sm ${s.className}`} aria-hidden />
              {s.label}: <span className="tabular-nums">{formatEur(values[s.key])}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm tabular-nums">
          <span className={d.refunded > 0 ? 'text-red-700 dark:text-red-400' : ''}>
            {refundedText(d.refunded)}
          </span>
          {d.refundedCount > 0 ? (
            <span className="text-muted-foreground">
              {' '}
              ({plural(d.refundedCount, 'devolución', 'devoluciones')})
            </span>
          ) : null}
          <span className="text-muted-foreground"> · </span>
          <span className="font-medium">Cobrado neto: {formatEur(d.collected)}</span>
        </p>
      </div>

      {methods.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Por forma de cobro</h3>
          <ul className="divide-y rounded-lg border">
            {methods.map((m) => (
              <li key={m.method} className="space-y-1.5 px-3 py-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="text-sm font-medium">
                    {ADMIN_CHARGE_METHOD_LABELS[m.method]}
                  </span>
                  <span className="text-sm tabular-nums">
                    {formatEur(m.collectedGross)}{' '}
                    <span className="text-muted-foreground">de {formatEur(m.expected)}</span>
                  </span>
                </div>
                <Meter
                  values={{
                    collected: m.collectedGross,
                    inProgress: m.inProgress,
                    pending: m.pending,
                  }}
                  total={m.expected}
                  label={`${ADMIN_CHARGE_METHOD_LABELS[m.method]}: cobrado frente a lo esperado`}
                  thin
                />
                <p className="text-xs tabular-nums text-muted-foreground">
                  {[
                    m.inProgress > 0
                      ? `${m.method === 'sepa' ? 'En remesa' : 'En curso'} ${formatEur(m.inProgress)}`
                      : null,
                    m.pending > 0 || m.inProgress === 0
                      ? `Pendiente ${formatEur(m.pending)}`
                      : null,
                    m.refunded > 0 ? refundedText(m.refunded) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" size="sm">
          <Link href="/admin/receivables">
            Cobros pendientes <ArrowRight className="ml-1 size-4" />
          </Link>
        </Button>
        <Button asChild variant="outline" size="sm">
          <Link href="/admin/billing-calendar">
            Calendario de cobros <ArrowRight className="ml-1 size-4" />
          </Link>
        </Button>
      </div>
    </div>
  );
}

/** Barra segmentada (cobrado, en curso, pendiente) sobre lo esperado. */
function Meter({
  values,
  total,
  label,
  thin,
}: {
  values: Record<(typeof SEGMENTS)[number]['key'], number>;
  total: number;
  label: string;
  thin?: boolean;
}) {
  const pct = total > 0 ? Math.round((values.collected / total) * 100) : 0;
  return (
    <div
      className={`flex w-full gap-0.5 overflow-hidden rounded-full bg-muted ${thin ? 'h-1.5' : 'h-2.5'}`}
      role="progressbar"
      aria-label={label}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {total > 0
        ? SEGMENTS.map((s) =>
            values[s.key] > 0 ? (
              <div
                key={s.key}
                className={`h-full ${s.className}`}
                style={{ width: `${(values[s.key] / total) * 100}%` }}
                title={`${s.label}: ${formatEur(values[s.key])}`}
              />
            ) : null,
          )
        : null}
    </div>
  );
}

function Figure({
  label,
  value,
  hint,
  warn,
  strong,
  className = '',
}: {
  label: string;
  value: string;
  hint?: string;
  warn?: boolean;
  strong?: boolean;
  className?: string;
}) {
  return (
    <div className={`min-w-0 rounded-lg border p-3 ${className}`}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p
        className={`mt-1 tabular-nums ${strong ? 'text-xl font-semibold' : 'text-lg font-semibold'} ${
          warn ? 'text-amber-700 dark:text-amber-400' : ''
        }`}
      >
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
