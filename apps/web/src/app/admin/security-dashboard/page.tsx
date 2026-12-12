'use client';

import { SECURITY_EVENT_LABELS, type SecurityEventTypeValue } from '@storageos/shared';
import { AlertTriangle, Loader2, TrendingUp } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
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

import { AdminError } from '@/components/admin/admin-error';
import { AutoBlockCard } from '@/components/admin/security/auto-block-card';
import { BlockButton } from '@/components/admin/security/block-button';
import { BlocksCard } from '@/components/admin/security/blocks-card';
import { TwoFactorPolicyCard } from '@/components/admin/security/two-factor-policy-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useAdminSecurityStats, type SecurityEventStatsResponse } from '@/lib/admin/hooks';

type Window = '24h' | '7d' | '30d';

/** En hora de España. Por horas, con el día: la primera y la última no se confunden. */
function formatBucket(bucketIso: string, bucketSize: 'hour' | 'day'): string {
  return new Date(bucketIso).toLocaleString('es-ES', {
    timeZone: 'Europe/Madrid',
    day: 'numeric',
    month: 'short',
    ...(bucketSize === 'hour' ? { hour: '2-digit', minute: '2-digit' } : {}),
  });
}

const ALERT_KIND_LABELS: Record<string, string> = {
  ip: 'IP',
  email: 'Email',
  reuse: 'Sesión reutilizada',
  recovered: 'Sesión recuperada',
};

type ActiveAlert = SecurityEventStatsResponse['activeAlerts'][number];

function eventsHref(alert: ActiveAlert): string {
  const key = alert.kind === 'ip' ? 'ip' : 'email';
  return `/admin/security-events?${key}=${encodeURIComponent(alert.identifier)}`;
}

export default function SecurityDashboardPage() {
  const [windowSel, setWindowSel] = useState<Window>('24h');
  const stats = useAdminSecurityStats(windowSel);
  const data = stats.data;
  const loaded = Boolean(data);

  // El aviso de un bloqueo automático lleva a `#bloqueos`, que baja al cargar.
  useEffect(() => {
    if (loaded && window.location.hash === '#bloqueos') {
      document.getElementById('bloqueos')?.scrollIntoView();
    }
  }, [loaded]);

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Seguridad</h1>
          <p className="text-muted-foreground text-sm">
            Intentos de entrar, alertas de fuerza bruta y bloqueos. Se actualiza cada minuto.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" asChild>
            <Link href="/admin/security">Mi cuenta y sesiones</Link>
          </Button>
          <Select value={windowSel} onValueChange={(v) => setWindowSel(v as Window)}>
            <SelectTrigger className="w-44" aria-label="Periodo">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="24h">Últimas 24 horas</SelectItem>
              <SelectItem value="7d">Últimos 7 días</SelectItem>
              <SelectItem value="30d">Últimos 30 días</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </header>

      {stats.isLoading && (
        <div className="flex h-64 items-center justify-center text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" /> Cargando…
        </div>
      )}

      {stats.isError && (
        <AdminError
          message="No se pudieron cargar las cifras de seguridad."
          onRetry={() => void stats.refetch()}
        />
      )}

      {data && (
        <>
          {/* KPI cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 md:grid-cols-4">
            <KpiCard label="Eventos totales" value={data.total} />
            <KpiCard label="Tipos distintos" value={data.byEventType.length} />
            <KpiCard label="IP distintas" value={data.uniqueIps} />
            <KpiCard
              label="Alertas activas"
              value={data.activeAlerts.filter((a) => !a.blocked).length}
              danger={data.activeAlerts.some((a) => !a.blocked)}
            />
          </div>

          {/* Active alerts */}
          {data.activeAlerts.length > 0 && (
            <Card className="border-destructive">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-destructive">
                  <AlertTriangle className="size-4" />
                  Alertas de los últimos {data.bruteForceWindowMinutes} min (desde{' '}
                  {data.bruteForceThreshold} fallos)
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2">
                  {data.activeAlerts.map((a) => (
                    <li
                      key={`${a.kind}:${a.identifier}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-destructive/30 p-2"
                    >
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <Badge variant="outline">{ALERT_KIND_LABELS[a.kind] ?? a.kind}</Badge>
                        <Link
                          href={eventsHref(a)}
                          className="break-all font-mono text-sm hover:underline"
                        >
                          {a.identifier}
                        </Link>
                      </span>
                      <span className="flex items-center gap-1">
                        {a.kind === 'ip' || a.kind === 'email' ? (
                          <>
                            <Badge variant={a.blocked ? 'secondary' : 'destructive'}>
                              {a.count} fallos
                            </Badge>
                            <BlockButton kind={a.kind} value={a.identifier} label="Bloquear" />
                          </>
                        ) : (
                          <Badge variant="destructive">
                            {a.count === 1 ? '1 vez' : `${a.count} veces`}
                          </Badge>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          {/* Timeseries */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <TrendingUp className="size-4" />
                Eventos por {data.bucket === 'hour' ? 'hora' : 'día'}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {data.timeseries.length === 0 ? (
                <p className="text-muted-foreground py-12 text-center text-sm">
                  Sin eventos en el periodo
                </p>
              ) : (
                <div className="h-64 w-full">
                  <ResponsiveContainer
                    width="100%"
                    height="100%"
                    initialDimension={{ width: 300, height: 256 }}
                  >
                    <BarChart
                      data={data.timeseries.map((t) => ({
                        ...t,
                        label: formatBucket(t.bucket, data.bucket),
                      }))}
                    >
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="label" fontSize={11} />
                      <YAxis allowDecimals={false} fontSize={11} />
                      <Tooltip />
                      <Bar
                        dataKey="count"
                        name="Eventos"
                        fill="hsl(var(--primary))"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Entradas al panel admin */}
          {data.adminLogins.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Entradas al panel admin</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="h-56 w-full">
                  <ResponsiveContainer
                    width="100%"
                    height="100%"
                    initialDimension={{ width: 300, height: 224 }}
                  >
                    <BarChart
                      data={data.adminLogins.map((t) => ({
                        ...t,
                        label: formatBucket(t.bucket, data.bucket),
                      }))}
                    >
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="label" fontSize={11} />
                      <YAxis allowDecimals={false} fontSize={11} />
                      <Tooltip />
                      <Legend />
                      <Bar
                        dataKey="success"
                        name="Correctas"
                        fill="hsl(var(--primary))"
                        radius={[4, 4, 0, 0]}
                      />
                      <Bar
                        dataKey="failed"
                        name="Fallidas"
                        fill="hsl(var(--destructive))"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}

      <BlocksCard />
      <AutoBlockCard />

      {data && (
        <>
          {/* Top tables */}
          <div className="grid gap-4 md:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>IP con más fallos</CardTitle>
              </CardHeader>
              <CardContent>
                {data.topIps.length === 0 ? (
                  <p className="text-muted-foreground text-sm">Sin datos</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-muted-foreground text-left">
                          <th className="py-2">IP</th>
                          <th className="text-right">Fallos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.topIps.map((t) => (
                          <tr key={t.ip} className="border-t">
                            <td className="break-all py-1.5 font-mono">
                              <Link
                                href={`/admin/security-events?ip=${encodeURIComponent(t.ip)}`}
                                className="hover:underline"
                              >
                                {t.ip}
                              </Link>
                            </td>
                            <td className="whitespace-nowrap text-right">
                              <Badge variant={t.exceedsThreshold ? 'destructive' : 'secondary'}>
                                {t.count}
                              </Badge>
                              <BlockButton kind="ip" value={t.ip} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Emails con más fallos</CardTitle>
              </CardHeader>
              <CardContent>
                {data.topEmails.length === 0 ? (
                  <p className="text-muted-foreground text-sm">Sin datos</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-muted-foreground text-left">
                          <th className="py-2">Email</th>
                          <th className="text-right">Fallos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.topEmails.map((t) => (
                          <tr key={t.email} className="border-t">
                            <td className="break-all py-1.5 text-xs">
                              <Link
                                href={`/admin/security-events?email=${encodeURIComponent(t.email)}`}
                                className="font-mono hover:underline"
                              >
                                {t.email}
                              </Link>
                              {t.tenantId && (
                                <Link
                                  href={`/admin/tenants/${t.tenantId}`}
                                  className="text-primary ml-2 hover:underline"
                                >
                                  {t.tenantName}
                                </Link>
                              )}
                            </td>
                            <td className="whitespace-nowrap text-right">
                              <Badge variant={t.exceedsThreshold ? 'destructive' : 'secondary'}>
                                {t.count}
                              </Badge>
                              <BlockButton kind="email" value={t.email} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* By event type breakdown */}
          <Card>
            <CardHeader>
              <CardTitle>Por tipo de evento</CardTitle>
            </CardHeader>
            <CardContent>
              {data.byEventType.length === 0 ? (
                <p className="text-muted-foreground text-sm">Sin datos</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {data.byEventType.map((b) => (
                    <Badge key={b.eventType} variant="outline">
                      {SECURITY_EVENT_LABELS[b.eventType as SecurityEventTypeValue] ?? b.eventType}
                      <span className="text-muted-foreground ml-2">{b.count}</span>
                    </Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </>
      )}

      <TwoFactorPolicyCard />
    </div>
  );
}

function KpiCard({
  label,
  value,
  danger = false,
}: {
  label: string;
  value: number;
  danger?: boolean;
}) {
  return (
    <Card className={danger ? 'border-destructive' : ''}>
      <CardContent className="pt-6">
        <p className="text-muted-foreground text-xs uppercase tracking-wide">{label}</p>
        <p className={`mt-2 text-3xl font-bold ${danger ? 'text-destructive' : ''}`}>{value}</p>
      </CardContent>
    </Card>
  );
}
