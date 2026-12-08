'use client';

import { type SuccessStoryStatsPeriod } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { useSuccessStoryStats } from '@/lib/admin/success-stories-hooks';
import { formatNumber } from '@/lib/format';

const PERIODS: { value: SuccessStoryStatsPeriod; label: string }[] = [
  { value: '30', label: '30 días' },
  { value: '90', label: '90 días' },
  { value: 'all', label: 'Todo' },
];

/**
 * Lo que ha traído el caso: visitas y clics (sin contar al equipo ni a quien
 * eligió «Solo necesarias»), formularios enviados y los leads que salieron de
 * él, con cuántos crearon su cuenta y cuántos pagan.
 */
export function SuccessStoryResultsCard({
  storyId,
  published,
}: {
  storyId: string;
  published: boolean;
}) {
  const [period, setPeriod] = useState<SuccessStoryStatsPeriod>('30');
  const stats = useSuccessStoryStats(storyId, period);
  const s = stats.data;
  const rows: { label: string; value: number | undefined; hint?: string }[] = [
    { label: 'Visitas', value: s?.visits },
    { label: 'Clics en «Pide una demo»', value: s?.demoClicks },
    { label: 'Clics en «Prueba gratis»', value: s?.trialClicks },
    { label: 'Clics en «Visitar su web»', value: s?.websiteClicks },
    { label: 'Formularios enviados', value: s?.formSubmissions },
    {
      label: 'Leads',
      value: s?.leads,
      hint: 'Del formulario o de quien se registró desde el caso',
    },
    { label: 'Con cuenta', value: s?.withAccount, hint: 'Llegaron a «En prueba»' },
    { label: 'Pagando', value: s?.paying, hint: 'Llegaron a «Cliente»' },
  ];
  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 space-y-0 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-lg">Resultados</CardTitle>
          <CardDescription>
            Sin datos de quien visita: no cuentan el equipo ni quien elige «Solo necesarias». Los
            leads, con el mismo criterio que Leads → Resultados.
          </CardDescription>
        </div>
        <div className="flex shrink-0 gap-1" role="group" aria-label="Periodo">
          {PERIODS.map((p) => (
            <Button
              key={p.value}
              size="sm"
              variant={period === p.value ? 'default' : 'outline'}
              aria-pressed={period === p.value}
              onClick={() => setPeriod(p.value)}
            >
              {p.label}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        {stats.isError ? (
          <div className="flex items-center gap-3 text-sm text-muted-foreground">
            No se pudieron cargar los resultados.
            <Button size="sm" variant="outline" onClick={() => void stats.refetch()}>
              Reintentar
            </Button>
          </div>
        ) : (
          <>
            {!published && (
              <p className="mb-3 text-xs text-muted-foreground">
                El caso no está publicado: solo cuenta mientras se ve en la web.
              </p>
            )}
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {rows.map((r) => (
                <div key={r.label} className="rounded-lg border p-3">
                  <dt className="text-xs text-muted-foreground">{r.label}</dt>
                  <dd className="mt-1 text-2xl font-semibold tabular-nums">
                    {r.value === undefined ? (
                      <Loader2 className="size-4 animate-spin text-muted-foreground" />
                    ) : (
                      formatNumber(r.value, 0)
                    )}
                  </dd>
                  {r.hint && <p className="mt-0.5 text-xs text-muted-foreground">{r.hint}</p>}
                </div>
              ))}
            </dl>
          </>
        )}
      </CardContent>
    </Card>
  );
}
