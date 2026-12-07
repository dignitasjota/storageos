'use client';

import { PLATFORM_EMAIL_KIND_INFO, type PlatformEmailKind } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import Link from 'next/link';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useEmailProblems, useEmailStats } from '@/lib/admin/comms-hooks';
import { formatDateTime } from '@/lib/format';

// Colores de estado (entregado, en camino, fallido, rebotado) de las gráficas del panel.
const SERIES = [
  { key: 'delivered', label: 'Entregados', color: '#1baf7a' },
  { key: 'pending', label: 'En camino', color: '#94a3b8' },
  { key: 'failed', label: 'Fallidos o bloqueados', color: '#eda100' },
  { key: 'bounced', label: 'Rebotados', color: '#e34948' },
] as const;

function kindLabel(kind: string | null): string {
  if (!kind) return 'Sin tipo';
  return PLATFORM_EMAIL_KIND_INFO[kind as PlatformEmailKind]?.label ?? kind;
}

/** Correos por semana y por tipo. */
export function EmailStatsPanel() {
  const stats = useEmailStats(8);
  if (stats.isLoading) return <Loader2 className="size-5 animate-spin text-muted-foreground" />;
  // Un fallo no se pinta como un gráfico vacío.
  if (stats.isError) {
    return <LoadError what="el resumen" onRetry={() => void stats.refetch()} />;
  }
  const weeks = (stats.data?.weeks ?? []).map((w) => ({
    label: new Date(`${w.week}T00:00:00`).toLocaleDateString('es-ES', {
      day: 'numeric',
      month: 'short',
    }),
    delivered: w.delivered,
    bounced: w.bounced,
    failed: w.failed,
    pending: Math.max(0, w.sent - w.delivered - w.bounced - w.failed),
  }));
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Correos por semana</CardTitle>
          <p className="text-xs text-muted-foreground">
            Semanas de lunes a domingo, en hora de España. Cada correo cuenta una vez aunque la cola
            lo reintentara.
          </p>
        </CardHeader>
        <CardContent>
          <div className="h-64">
            <ResponsiveContainer
              width="100%"
              height="100%"
              initialDimension={{ width: 600, height: 256 }}
            >
              <BarChart data={weeks} margin={{ top: 4, right: 8, bottom: 0, left: -16 }}>
                <CartesianGrid vertical={false} strokeOpacity={0.15} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} fontSize={12} />
                <Tooltip cursor={{ fillOpacity: 0.06 }} />
                <Legend
                  wrapperStyle={{ fontSize: 12 }}
                  formatter={(value: string) => <span className="text-foreground">{value}</span>}
                />
                {SERIES.map((s, i) => (
                  <Bar
                    key={s.key}
                    dataKey={s.key}
                    name={s.label}
                    stackId="a"
                    fill={s.color}
                    stroke="var(--background, #fff)"
                    strokeWidth={2}
                    radius={i === SERIES.length - 1 ? [4, 4, 0, 0] : 0}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Por tipo de correo (8 semanas)</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1.5 pr-3 font-medium">Tipo</th>
                <th className="py-1.5 pr-3 text-right font-medium">Total</th>
                <th className="py-1.5 pr-3 text-right font-medium">Entregados</th>
                <th className="py-1.5 pr-3 text-right font-medium">Rebotados</th>
                <th className="py-1.5 pr-3 text-right font-medium">Fallidos</th>
                <th className="py-1.5 text-right font-medium">Bloqueados</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {(stats.data?.byKind ?? []).map((k) => (
                <tr key={k.kind ?? 'other'}>
                  <td className="py-1.5 pr-3">{kindLabel(k.kind)}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{k.total}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{k.delivered}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{k.bounced}</td>
                  <td className="py-1.5 pr-3 text-right tabular-nums">{k.failed}</td>
                  <td className="py-1.5 text-right tabular-nums">{k.suppressed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
    </div>
  );
}

/** Direcciones con rebotes o fallos repetidos en 90 días. */
export function EmailProblemsPanel({
  onOpenAddress,
}: {
  /** Abre la ficha de la dirección. */
  onOpenAddress?: (email: string) => void;
}) {
  const problems = useEmailProblems();
  if (problems.isLoading) return <Loader2 className="size-5 animate-spin text-muted-foreground" />;
  // Un fallo no se pinta como «todo bien».
  if (problems.isError) {
    return (
      <LoadError what="las direcciones con problemas" onRetry={() => void problems.refetch()} />
    );
  }
  const rows = problems.data ?? [];
  if (rows.length === 0) {
    return (
      <p className="rounded-md border bg-card px-4 py-10 text-center text-sm text-muted-foreground">
        Ninguna dirección con rebotes o fallos repetidos en 90 días, ni bloqueada a la que se siga
        escribiendo.
      </p>
    );
  }
  return (
    <ul className="divide-y rounded-md border bg-card">
      {rows.map((p) => (
        <li key={p.recipient} className="space-y-1 px-4 py-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {onOpenAddress ? (
              <button
                type="button"
                className="break-all text-left font-medium text-primary hover:underline"
                onClick={() => onOpenAddress(p.recipient)}
              >
                {p.recipient}
              </button>
            ) : (
              <span className="font-medium">{p.recipient}</span>
            )}
            {p.isOwner && <Badge variant="destructive">Propietario</Badge>}
            {p.blocked && (
              <Badge
                variant="outline"
                className="bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300"
              >
                Bloqueada
              </Badge>
            )}
            <span className="text-xs text-muted-foreground">
              {problemCounts(p)} · el último, {formatDateTime(p.lastAt)}
            </span>
          </div>
          {p.tenantId && (
            <Link
              href={`/admin/tenants/${p.tenantId}`}
              className="text-xs text-primary hover:underline"
            >
              {p.tenantName ?? 'Ver tenant'}
            </Link>
          )}
          {p.lastError && <p className="text-xs text-destructive">{p.lastError}</p>}
          {p.blocked && (
            <p className="text-xs text-muted-foreground">
              No recibe nada de la plataforma.{' '}
              <Link
                href={`/admin/email?suppression=${encodeURIComponent(p.recipient)}#bloqueadas`}
                className="text-primary hover:underline"
              >
                Ver en «Direcciones bloqueadas»
              </Link>{' '}
              si el buzón ya funciona, o corrige el email del usuario en su ficha.
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** «2 rebotes · 1 fallo · 3 no enviados (bloqueada)», sin los ceros. */
function problemCounts(p: { bounced: number; failed: number; suppressed: number }): string {
  const parts = [
    p.bounced ? plural(p.bounced, 'rebote', 'rebotes') : '',
    p.failed ? plural(p.failed, 'fallo', 'fallos') : '',
    p.suppressed ? plural(p.suppressed, 'no enviado', 'no enviados') + ' por estar bloqueada' : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

function LoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border bg-card px-4 py-6 text-sm">
      <p className="text-destructive">No se ha podido cargar {what}.</p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Reintentar
      </Button>
    </div>
  );
}
