'use client';

import { Download, Loader2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { AnnotationsCard } from './annotations-card';
import { BusinessAlertsCard } from './business-alerts-card';
import { ChurnByReasonCard } from './churn-by-reason-card';
import { ClientStatesCard } from './client-states-card';
import { ConcentrationCard } from './concentration-card';
import { GoalsCard } from './goals-card';
import { LtvCard } from './ltv-card';
import { MonthlyReportCard } from './monthly-report-card';
import { MrrBreakdownCard } from './mrr-breakdown-card';
import { MrrForecastCard } from './mrr-forecast-card';
import { MrrMovementsCard } from './mrr-movements-card';
import { PaymentRetriesCard } from './payment-retries-card';
import { QuoteOffersCard } from './quote-offers-card';
import { RetentionCohortsCard } from './retention-cohorts-card';
import { RevenueSeriesCard } from './revenue-series-card';
import { ThisMonthCard } from './this-month-card';
import { TrialFunnelCard } from './trial-funnel-card';

import {
  annotationLines,
  monthLabelKey,
  useAnnotationsByLabel,
} from '@/components/admin/metrics/annotation-lines';
import { BreakdownProvider, useOpenBreakdown } from '@/components/admin/metrics/breakdown-sheet';
import { Delta, PeriodSelect } from '@/components/admin/period-select';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { grossAndRefundedText } from '@/lib/admin/cash';
import { useAdminMetrics } from '@/lib/admin/hooks';
import { downloadCsv } from '@/lib/csv';
import { formatEur, formatEurShort, formatPct, plural } from '@/lib/format';

const STATUS_META: {
  key: 'active' | 'pastDue' | 'trial' | 'readOnly' | 'suspended' | 'cancelled';
  label: string;
  color: string;
}[] = [
  { key: 'active', label: 'Activos', color: '#16a34a' },
  { key: 'pastDue', label: 'Pago atrasado', color: '#dc2626' },
  { key: 'trial', label: 'En prueba', color: '#eab308' },
  { key: 'readOnly', label: 'Solo lectura (prueba sin pagar)', color: '#a855f7' },
  { key: 'suspended', label: 'Suspendidos', color: '#f97316' },
  { key: 'cancelled', label: 'Cancelados', color: '#94a3b8' },
];

const PLAN_COLORS = ['#2563eb', '#16a34a', '#a855f7', '#f97316', '#06b6d4', '#eab308', '#ec4899'];

export default function AdminMetricsPage() {
  return (
    <BreakdownProvider>
      <MetricsContent />
    </BreakdownProvider>
  );
}

/** Qué cifra del desglose abre cada estado de «Tenants». */
const STATE_BREAKDOWN: Record<(typeof STATUS_META)[number]['key'], string> = {
  active: 'active',
  pastDue: 'past_due',
  trial: 'trial',
  readOnly: 'read_only',
  suspended: 'suspended',
  cancelled: 'cancelled',
};

function MetricsContent() {
  const [months, setMonths] = useState(12);
  const metrics = useAdminMetrics(months);
  const open = useOpenBreakdown();
  const notes = useAnnotationsByLabel();

  if (metrics.isLoading) {
    return (
      <div className="flex h-[60vh] items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!metrics.data) {
    return (
      <div className="px-4 py-4 sm:px-6 sm:py-6 text-sm text-muted-foreground">
        No hemos podido cargar las métricas.
      </div>
    );
  }

  const m = metrics.data;

  const statusPie = STATUS_META.map((s) => ({
    label: s.label,
    color: s.color,
    value: m.tenants[s.key],
  })).filter((d) => d.value > 0);

  const planPie = m.tenantsByPlan
    .filter((p) => p.count > 0)
    .map((p, i) => ({
      label: p.planName || p.planSlug,
      value: p.count,
      mrr: p.mrr,
      trial: p.trial,
      paying: p.paying,
      color: PLAN_COLORS[i % PLAN_COLORS.length] ?? '#94a3b8',
    }));
  const trials = m.trialsEndedThisMonth;
  // Convierten las que pagaron (aunque después se dieran de baja).
  const trialConversion =
    trials.ended > 0 ? ((trials.converted + trials.churned) / trials.ended) * 100 : null;

  function exportCsv() {
    type Row = {
      signups: number;
      cancellations: number;
      gross: number;
      refunded: number;
      collected: number;
    };
    const empty = (): Row => ({
      signups: 0,
      cancellations: 0,
      gross: 0,
      refunded: 0,
      collected: 0,
    });
    const byLabel = new Map<string, Row>();
    for (const g of m.monthlyGrowth) {
      byLabel.set(g.label, { ...empty(), signups: g.signups, cancellations: g.cancellations });
    }
    for (const r of m.monthlySaasRevenue) {
      const e = byLabel.get(r.label) ?? empty();
      e.gross = r.collectedGross;
      e.refunded = r.refunded;
      e.collected = r.collected;
      byLabel.set(r.label, e);
    }
    const rows: (string | number)[][] = [
      [
        'Mes',
        'Altas',
        'Bajas',
        'Cobrado con IVA (EUR)',
        'Devuelto con IVA (EUR)',
        'Cobrado neto con IVA (EUR)',
      ],
    ];
    for (const [label, v] of byLabel) {
      rows.push([label, v.signups, v.cancellations, v.gross, -v.refunded, v.collected]);
    }
    downloadCsv('metricas-mensuales.csv', rows);
  }

  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Métricas</h1>
          <p className="text-sm text-muted-foreground">
            Vista global de la plataforma. Se actualiza cada minuto. El MRR y el ARPU van sin IVA;
            lo cobrado, con IVA.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <PeriodSelect value={months} onChange={setMonths} />
          <Button variant="outline" size="sm" onClick={exportCsv}>
            <Download className="mr-1 size-4" /> Exportar CSV
          </Button>
        </div>
      </div>

      {/* Lo que se cobra este mes a los tenants */}
      <ThisMonthCard />

      {/* Objetivos y avisos */}
      <section className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        <GoalsCard />
        <BusinessAlertsCard />
      </section>

      {/* El periodo elegido frente a los mismos meses justo antes */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">
          Últimos {months} meses frente a los {months} anteriores y a los mismos del año pasado
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <MetricCard
            label="Altas"
            value={m.period.current.signups}
            hint={
              <>
                <Delta current={m.period.current.signups} previous={m.period.previous.signups} />
                <Delta
                  current={m.period.current.signups}
                  previous={m.period.lastYear.signups}
                  against="lastYear"
                />
              </>
            }
          />
          <MetricCard
            label="Bajas"
            value={m.period.current.cancellations}
            hint={
              <>
                <Delta
                  current={m.period.current.cancellations}
                  previous={m.period.previous.cancellations}
                  invert
                />
                <Delta
                  current={m.period.current.cancellations}
                  previous={m.period.lastYear.cancellations}
                  invert
                  against="lastYear"
                />
              </>
            }
          />
          <MetricCard
            label="Cobrado neto (con IVA)"
            value={formatEur(m.period.current.collected)}
            hint={
              <>
                <span className="block text-xs text-muted-foreground">
                  {grossAndRefundedText(m.period.current.collectedGross, m.period.current.refunded)}
                </span>
                <Delta
                  current={m.period.current.collected}
                  previous={m.period.previous.collected}
                />
                <Delta
                  current={m.period.current.collected}
                  previous={m.period.lastYear.collected}
                  against="lastYear"
                />
              </>
            }
          />
        </div>
      </section>

      {/* Tenants por estado */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">Tenants</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
          <MetricCard label="Total" value={m.tenants.total} />
          <MetricCard
            label="Activos"
            value={m.tenants.active}
            hint="al día"
            onClick={() => open({ metric: STATE_BREAKDOWN.active })}
          />
          <MetricCard
            label="Pago atrasado"
            value={m.tenants.pastDue}
            hint="siguen en el MRR"
            accent={m.tenants.pastDue > 0 ? 'amber' : undefined}
            onClick={() => open({ metric: STATE_BREAKDOWN.pastDue })}
          />
          <MetricCard
            label="En prueba"
            value={m.tenants.trial}
            onClick={() => open({ metric: STATE_BREAKDOWN.trial })}
          />
          <MetricCard
            label="Solo lectura"
            value={m.tenants.readOnly}
            hint="prueba terminada sin pagar"
            onClick={() => open({ metric: STATE_BREAKDOWN.readOnly })}
          />
          <MetricCard
            label="Suspendidos"
            value={m.tenants.suspended}
            onClick={() => open({ metric: STATE_BREAKDOWN.suspended })}
          />
          <MetricCard
            label="Cancelados"
            value={m.tenants.cancelled}
            onClick={() => open({ metric: STATE_BREAKDOWN.cancelled })}
          />
        </div>
      </section>

      {/* Negocio */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">Negocio</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <MetricCard
            label="MRR (sin IVA)"
            value={formatEur(m.mrr.total)}
            hint={
              <>
                plan + extras
                <Delta current={m.mrr.total} previous={m.lastYear.mrr} against="lastYear" />
              </>
            }
            onClick={() => open({ metric: 'paying' })}
          />
          <MetricCard
            label="Ingreso medio / tenant (sin IVA)"
            value={formatEur(m.averageRevenuePerTenant)}
            hint={
              <>
                {plural(m.payingTenants, 'tenant que paga', 'tenants que pagan')}
                <Delta
                  current={m.payingTenants}
                  previous={m.lastYear.payingTenants}
                  against="lastYear"
                />
              </>
            }
            onClick={() => open({ metric: 'paying' })}
          />
          <MetricCard
            label="Altas este mes"
            value={m.signupsThisMonth}
            hint={
              <Delta
                current={m.signupsThisMonth}
                previous={m.lastYear.signupsThisMonth}
                against="lastYear"
              />
            }
            onClick={() => open({ metric: 'signups' })}
          />
          <MetricCard
            label="Churn (mes)"
            value={formatPct(m.churnRatePercent)}
            hint={
              <>
                {plural(m.cancellationsThisMonth, 'baja', 'bajas')} de clientes que pagaban
                <Delta
                  current={m.cancellationsThisMonth}
                  previous={m.lastYear.cancellationsThisMonth}
                  invert
                  against="lastYear"
                />
              </>
            }
            onClick={() => open({ metric: 'churned', month: currentMonthKey() })}
          />
          <MetricCard
            label="Trials por expirar"
            value={m.trialsExpiringSoon}
            hint="próx. 7 días"
            accent={m.trialsExpiringSoon > 0 ? 'amber' : undefined}
          />
          <MetricCard
            label="Tickets abiertos"
            value={m.openSupportTickets}
            accent={m.openSupportTickets > 0 ? 'amber' : undefined}
          />
          <MetricCard
            label="Pruebas terminadas (mes)"
            value={m.trialsEndedThisMonth.ended}
            hint={
              trials.ended > 0
                ? `${trials.converted} pagan · ${trials.toFree} sin pagar · ${plural(trials.churned, 'pagó y se fue', 'pagaron y se fueron')}`
                : 'ninguna este mes'
            }
          />
          <MetricCard
            label="Conversión de pruebas (mes)"
            value={trialConversion === null ? '—' : formatPct(trialConversion, 0)}
            hint="pasan a pagar un plan"
          />
        </div>
      </section>

      <section className="grid gap-4 lg:grid-cols-3 [&>*]:min-w-0">
        <MrrBreakdownCard b={m.mrrBreakdown} />
        <div className="lg:col-span-2">
          <ClientStatesCard months={months} />
        </div>
      </section>

      {/* Distribuciones (tarta) */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">Distribución</h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 [&>*]:min-w-0">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Tenants por estado</CardTitle>
            </CardHeader>
            <CardContent>
              <DonutChart data={statusPie} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Tenants por plan</CardTitle>
              <p className="text-xs text-muted-foreground">
                Solo los vivos. MRR de la cuota sin IVA (los extras van aparte).
              </p>
            </CardHeader>
            <CardContent>
              <DonutChart
                data={planPie}
                subtitle={(d) =>
                  [
                    d.trial ? `${d.trial} en prueba` : null,
                    d.paying ? `${d.paying} ${d.paying === 1 ? 'paga' : 'pagan'}` : null,
                    d.mrr ? formatEurShort(d.mrr) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                }
              />
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Series mensuales (barras) */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">
          Evolución ({months} meses)
        </h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 [&>*]:min-w-0">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Altas vs bajas de tenants</CardTitle>
              <p className="text-xs text-muted-foreground">
                Bajas: clientes que pagaban. Una prueba que acaba sin pagar no cuenta. Pulsa una
                barra para ver los tenants.
              </p>
            </CardHeader>
            <CardContent>
              <div className="h-64">
                <ResponsiveContainer
                  width="100%"
                  height="100%"
                  initialDimension={{ width: 150, height: 150 }}
                >
                  <BarChart
                    data={m.monthlyGrowth}
                    margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid
                      strokeDasharray="3 3"
                      vertical={false}
                      stroke="hsl(var(--border))"
                    />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      width={28}
                    />
                    <Tooltip contentStyle={{ borderRadius: 8, fontSize: 13 }} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    {annotationLines(
                      notes,
                      m.monthlyGrowth.map((g) => g.label),
                    )}
                    <Bar
                      dataKey="signups"
                      name="Altas"
                      fill="#16a34a"
                      radius={[3, 3, 0, 0]}
                      className="cursor-pointer"
                      onClick={(e: { payload?: { label?: string } }) => {
                        const month = e.payload?.label ? monthLabelKey(e.payload.label) : null;
                        if (month) open({ metric: 'signups', month });
                      }}
                    />
                    <Bar
                      dataKey="cancellations"
                      name="Bajas"
                      fill="#ef4444"
                      radius={[3, 3, 0, 0]}
                      className="cursor-pointer"
                      onClick={(e: { payload?: { label?: string } }) => {
                        const month = e.payload?.label ? monthLabelKey(e.payload.label) : null;
                        if (month) open({ metric: 'churned', month });
                      }}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                Ingresos de suscripción cobrados (con IVA)
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                Cada cobro en el mes en que se cobró; lo devuelto, aparte, en el mes de la
                devolución. Neto = cobrado − devuelto.
              </p>
            </CardHeader>
            <CardContent>
              <div className="h-64">
                <ResponsiveContainer
                  width="100%"
                  height="100%"
                  initialDimension={{ width: 150, height: 150 }}
                >
                  <BarChart
                    data={m.monthlySaasRevenue}
                    margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid
                      strokeDasharray="3 3"
                      vertical={false}
                      stroke="hsl(var(--border))"
                    />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      tickFormatter={formatEurShort}
                      tick={{ fontSize: 11 }}
                      tickLine={false}
                      axisLine={false}
                      width={52}
                    />
                    <Tooltip
                      formatter={(v) => formatEur(Number(v) || 0)}
                      contentStyle={{ borderRadius: 8, fontSize: 13 }}
                    />
                    {annotationLines(
                      notes,
                      m.monthlySaasRevenue.map((r) => r.label),
                    )}
                    <Bar
                      dataKey="collectedGross"
                      name="Cobrado"
                      fill="#2563eb"
                      radius={[3, 3, 0, 0]}
                    />
                    <Bar dataKey="refunded" name="Devuelto" fill="#dc2626" radius={[3, 3, 0, 0]} />
                    <Bar dataKey="collected" name="Neto" fill="#64748b" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Embudo de pruebas (las pruebas que pasan a pagar, aparte de la retención) */}
      <section id="embudo-pruebas" className="min-w-0 scroll-mt-4">
        <TrialFunnelCard months={months} />
        <QuoteOffersCard />
      </section>
      <section className="min-w-0">
        <MrrMovementsCard months={months} />
      </section>
      <section className="min-w-0">
        <RevenueSeriesCard months={months} />
      </section>
      <section className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        <MrrForecastCard />
        <ConcentrationCard />
      </section>

      {/* Cohortes de retención + churn por razón */}
      <section className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        <RetentionCohortsCard months={months} />
        <ChurnByReasonCard months={months} />
      </section>

      {/* Recuperación de cobros (retry analysis) */}
      <section className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        <PaymentRetriesCard months={months} />
        <MonthlyReportCard />
      </section>

      {/* LTV + cohortes de ingresos */}
      <section className="min-w-0">
        <LtvCard months={months} />
      </section>

      <section className="min-w-0">
        <AnnotationsCard />
      </section>

      {/* Totales de plataforma */}
      <section>
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">
          Plataforma (todos los tenants)
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5">
          <MetricCard label="Locales" value={m.platform.facilities} />
          <MetricCard label="Trasteros" value={m.platform.units} />
          <MetricCard label="Inquilinos" value={m.platform.customers} />
          <MetricCard label="Contratos" value={m.platform.contracts} />
          <MetricCard label="Usuarios" value={m.platform.users} />
        </div>
      </section>
    </div>
  );
}

type DonutDatum = {
  label: string;
  value: number;
  color: string;
  mrr?: number;
  trial?: number;
  paying?: number;
};

function DonutChart({
  data,
  subtitle,
}: {
  data: DonutDatum[];
  subtitle?: (d: DonutDatum) => string | undefined;
}) {
  const total = data.reduce((s, d) => s + d.value, 0);
  if (total === 0) {
    return <p className="py-10 text-center text-sm text-muted-foreground">Sin datos.</p>;
  }
  return (
    <div className="flex flex-col items-center gap-3 sm:flex-row">
      <div className="h-44 w-44 shrink-0">
        <ResponsiveContainer
          width="100%"
          height="100%"
          initialDimension={{ width: 150, height: 150 }}
        >
          <PieChart>
            <Pie
              data={data}
              innerRadius={46}
              outerRadius={78}
              paddingAngle={2}
              dataKey="value"
              nameKey="label"
            >
              {data.map((d) => (
                <Cell key={d.label} fill={d.color} />
              ))}
            </Pie>
            <Tooltip
              formatter={(v, n) => [String(v), n]}
              contentStyle={{ borderRadius: 8, fontSize: 13 }}
            />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="w-full min-w-0 space-y-1.5 text-sm">
        {data.map((d) => {
          const sub = subtitle?.(d);
          return (
            <li key={d.label} className="flex items-start justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="inline-block size-2.5 rounded-sm"
                  style={{ backgroundColor: d.color }}
                />
                {d.label}
              </span>
              <span className="text-right tabular-nums text-muted-foreground">
                {d.value} ({formatPct((d.value / total) * 100, 0)}){sub ? ` · ${sub}` : ''}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MetricCard({
  label,
  value,
  hint,
  accent,
  onClick,
}: {
  label: string;
  value: number | string;
  hint?: ReactNode;
  accent?: 'amber';
  /** Si se pasa, la tarjeta abre los tenants que forman la cifra. */
  onClick?: () => void;
}) {
  const body = (
    <>
      <CardHeader className="pb-1">
        <CardTitle className="text-xs font-normal text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <div
          className={`text-2xl font-semibold tracking-tight ${
            accent === 'amber' ? 'text-amber-600' : ''
          }`}
        >
          {value}
        </div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </CardContent>
    </>
  );
  if (!onClick) return <Card className="min-w-0">{body}</Card>;
  return (
    <Card className="min-w-0 transition-colors hover:bg-muted/40">
      <button
        type="button"
        onClick={onClick}
        className="block w-full text-left"
        title="Ver los tenants"
      >
        {body}
      </button>
    </Card>
  );
}

/** «AAAA-MM» del mes en curso en hora de España. */
function currentMonthKey(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
  }).format(new Date());
}
