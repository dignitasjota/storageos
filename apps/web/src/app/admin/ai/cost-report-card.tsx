'use client';

import { aiFeatureLabel } from '@storageos/shared';
import { Download, Loader2 } from 'lucide-react';
import { useState } from 'react';

import type { AiCostReportDto } from '@storageos/shared';

import { AdminError } from '@/components/admin/admin-error';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAdminAiReport } from '@/lib/admin/ai-hooks';
import { downloadCsv } from '@/lib/csv';
import { formatDate, formatEur, formatNumber } from '@/lib/format';

/** Los últimos 12 meses en hora de España, el actual primero. */
function lastMonths(): { value: string; label: string }[] {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
  const [y, m] = today.split('-').map(Number) as [number, number];
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    return {
      value: d.toISOString().slice(0, 7),
      label: d.toLocaleDateString('es-ES', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    };
  });
}

/** Costes por consulta: son fracciones de céntimo. */
function smallUsd(n: number | null): string {
  return n === null ? '—' : `${formatNumber(n, 4)} $`;
}

function csvOf(report: AiCostReportDto): (string | number)[][] {
  return [
    [
      'Fecha',
      'Función',
      'Modelo',
      'Consultas',
      'Llamadas',
      'Tokens entrada',
      'Tokens salida',
      'Coste ($)',
    ],
    ...report.rows.map((r) => [
      r.date,
      aiFeatureLabel(r.feature),
      r.model,
      r.queries,
      r.calls,
      r.inputTokens,
      r.outputTokens,
      r.costUsd,
    ]),
  ];
}

/** Coste de la IA de un mes por función y por día, y el margen de extras y planes. */
export function AiCostReportCard() {
  const [months] = useState(lastMonths);
  const [month, setMonth] = useState(months[0]!.value);
  const report = useAdminAiReport(month);
  const r = report.data;
  const maxDay = Math.max(...(r?.days.map((d) => d.costUsd) ?? [0]), 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Coste y margen</CardTitle>
        <CardDescription>
          Lo que cuesta la IA con la clave de la plataforma (sin WhatsApp) frente a lo que se cobra.
          Importes de planes y extras sin IVA.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={month} onValueChange={setMonth}>
            <SelectTrigger className="w-52" aria-label="Mes del informe">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {months.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            disabled={!r || r.rows.length === 0}
            onClick={() => r && downloadCsv(`coste-ia-${r.month}.csv`, csvOf(r))}
          >
            <Download className="mr-2 size-4" />
            CSV
          </Button>
        </div>

        {report.isError ? (
          <AdminError onRetry={() => void report.refetch()} />
        ) : !r ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Figure label="Coste del mes" value={`${formatNumber(r.costUsd)} $`}>
                ≈ {formatEur(r.costEur)}
              </Figure>
              <Figure label="Coste medio por consulta" value={smallUsd(r.avgCostPerQueryUsd)}>
                {formatNumber(r.queries, 0)} consultas
              </Figure>
              <Figure
                label="Coste medio por respuesta web"
                value={smallUsd(r.avgCostPerWebReplyUsd)}
              >
                {formatNumber(r.webReplies, 0)} respuestas
              </Figure>
              <Figure label="Cambio usado" value={`${formatNumber(r.usdEurRate, 4)} €/$`}>
                Se cambia en Finanzas
              </Figure>
            </div>
            {r.lowSample && r.queries > 0 && (
              <p className="text-xs text-muted-foreground">
                Pocas consultas este mes: las medias y los márgenes son solo orientativos.
              </p>
            )}

            {r.byFeature.length === 0 ? (
              <p className="text-sm text-muted-foreground">Sin consumo de IA este mes.</p>
            ) : (
              <>
                <section>
                  <h3 className="mb-1 text-sm font-medium">Por función</h3>
                  <ul className="divide-y text-sm">
                    {r.byFeature.map((f) => (
                      <li key={f.feature} className="flex flex-wrap justify-between gap-x-3 py-1.5">
                        <span>{f.label}</span>
                        <span className="text-muted-foreground">
                          {f.queries > 0
                            ? `${formatNumber(f.queries, 0)} consultas · ${smallUsd(f.avgCostPerQueryUsd)} cada una · `
                            : `${formatNumber(f.calls, 0)} llamadas · `}
                          <span className="text-foreground">{formatNumber(f.costUsd)} $</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>

                <section>
                  <h3 className="mb-1 text-sm font-medium">Por modelo</h3>
                  <ul className="divide-y text-sm">
                    {r.byModel.map((m) => (
                      <li key={m.model} className="flex flex-wrap justify-between gap-x-3 py-1.5">
                        <span className="break-all font-mono text-xs">
                          {m.model || '(sin modelo)'}
                          {!m.priceKnown && (
                            <span className="ml-1 font-sans text-muted-foreground">
                              (precio estimado)
                            </span>
                          )}
                        </span>
                        <span className="text-muted-foreground">
                          {formatNumber(m.calls, 0)} llamadas ·{' '}
                          <span className="text-foreground">{formatNumber(m.costUsd)} $</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>

                <section>
                  <h3 className="mb-1 text-sm font-medium">Por día</h3>
                  <div className="flex h-24 items-end gap-px" aria-hidden="true">
                    {r.days.map((d) => (
                      <div
                        key={d.date}
                        title={`${formatDate(d.date)}: ${formatNumber(d.costUsd)} $ · ${d.queries} consultas`}
                        className="min-w-0 flex-1 rounded-t bg-primary"
                        style={{
                          height: maxDay > 0 ? `${Math.max((d.costUsd / maxDay) * 100, 1)}%` : '1%',
                        }}
                      />
                    ))}
                  </div>
                  <details className="mt-1 text-sm">
                    <summary className="cursor-pointer text-xs text-muted-foreground">
                      Ver las cifras de cada día
                    </summary>
                    <ul className="mt-1 divide-y">
                      {r.days
                        .filter((d) => d.costUsd > 0 || d.queries > 0)
                        .map((d) => (
                          <li key={d.date} className="flex justify-between gap-2 py-1">
                            <span>{formatDate(d.date)}</span>
                            <span className="text-muted-foreground">
                              {formatNumber(d.queries, 0)} consultas · {formatNumber(d.costUsd)} $
                            </span>
                          </li>
                        ))}
                    </ul>
                  </details>
                </section>
              </>
            )}

            {r.extras.length > 0 && (
              <section>
                <h3 className="mb-1 text-sm font-medium">
                  Margen de los extras de consultas y de respuestas del chat web
                </h3>
                <ul className="space-y-2 text-sm">
                  {r.extras.map((e) => (
                    <li key={e.slug} className="rounded-md border p-3">
                      <p className="flex flex-wrap justify-between gap-2">
                        <span className="font-medium">{e.name}</span>
                        <Margin value={e.marginEur} />
                      </p>
                      <p className="text-muted-foreground">
                        {formatEur(e.priceEur)}/mes por{' '}
                        {[
                          e.queries > 0 ? `${formatNumber(e.queries, 0)} consultas` : '',
                          e.webReplies > 0
                            ? `${formatNumber(e.webReplies, 0)} respuestas del chat web`
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' y ')}
                        ; si se gastan todas cuestan{' '}
                        {e.fullUseCostEur === null ? '— (sin datos)' : formatEur(e.fullUseCostEur)}.
                      </p>
                      <p className="text-muted-foreground">
                        Contratadas ahora: {formatNumber(e.unitsContracted, 0)} (
                        {formatEur(e.revenueEur)}/mes).
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {r.plans.length > 0 && (
              <section>
                <h3 className="mb-1 text-sm font-medium">Margen de cada plan con asistente</h3>
                <ul className="space-y-2 text-sm">
                  {r.plans.map((p) => (
                    <li key={p.slug} className="rounded-md border p-3">
                      <p className="flex flex-wrap justify-between gap-2">
                        <span className="font-medium">
                          {p.name} · {formatEur(p.priceEur)}/mes
                        </span>
                        <Margin value={p.marginEur} />
                      </p>
                      <p className="text-muted-foreground">
                        {formatNumber(p.tenants, 0)} tenants · coste medio de IA{' '}
                        {formatEur(p.avgCostEur)} cada uno.
                      </p>
                      <p className="text-muted-foreground">
                        {p.queryLimit === null
                          ? 'Consultas sin tope.'
                          : `Si uno gasta sus ${formatNumber(p.queryLimit, 0)} consultas${
                              p.webLimit ? ' y las respuestas del chat web' : ''
                            }: ${
                              p.fullUseCostEur === null
                                ? 'sin datos para calcularlo.'
                                : `cuesta ${formatEur(p.fullUseCostEur)} y quedan ${formatEur(p.fullUseMarginEur ?? 0)}.`
                            }`}
                      </p>
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-xs text-muted-foreground">
                  El margen es la cuota menos la IA; no resta otros costes. Se usan los tenants que
                  hay ahora en cada plan.
                </p>
              </section>
            )}

            {r.whatsappCostUsd > 0 && (
              <p className="text-xs text-muted-foreground">
                IA de WhatsApp, aparte: {formatNumber(r.whatsappCostUsd)} $.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Figure({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold">{value}</p>
      <p className="text-xs text-muted-foreground">{children}</p>
    </div>
  );
}

function Margin({ value }: { value: number | null }) {
  if (value === null) return <span className="text-muted-foreground">Margen —</span>;
  return (
    <span className={value < 0 ? 'font-medium text-destructive' : 'font-medium'}>
      Margen {formatEur(value)}
    </span>
  );
}
