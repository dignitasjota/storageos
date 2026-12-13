import {
  formatSpainDateTime,
  maintenanceWindowText,
  PUBLIC_STATUS_HISTORY_DAYS,
  SERVICE_STATUS_LABELS,
  pendingMaintenances,
  type ServiceStatusValue,
} from '@storageos/shared';

import type { Metadata } from 'next';

import { ServiceTimeline } from '@/components/status/service-timeline';
import { StatusAutoRefresh } from '@/components/status/status-auto-refresh';
import { readPublicServiceStatus } from '@/lib/public-service-status';

export const metadata: Metadata = {
  title: 'Estado del servicio',
  robots: { index: false, follow: true },
};

export const dynamic = 'force-dynamic';

const TONE: Record<ServiceStatusValue | 'unknown', string> = {
  ok: 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950 dark:text-emerald-200',
  degraded:
    'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-200',
  incident:
    'border-red-200 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950 dark:text-red-200',
  unknown: 'border-border bg-muted text-foreground',
};

export default async function ServiceStatusPublicPage() {
  const { data, reachable, fetchedAt } = await readPublicServiceStatus();
  const maintenances = data ? pendingMaintenances(data.maintenances) : [];
  // Sin respuesta del servidor, un «todo funciona» guardado no se afirma.
  const tone = !data || (!reachable && data.status === 'ok') ? 'unknown' : data.status;
  return (
    <div className="container flex max-w-2xl flex-col gap-6 py-10">
      <StatusAutoRefresh />
      <h1 className="text-2xl font-semibold tracking-tight">Estado del servicio</h1>

      {!reachable && (
        <div role="alert" className={`rounded-md border px-4 py-3 text-sm ${TONE.degraded}`}>
          <p className="font-medium">Ahora mismo nuestro servidor no responde.</p>
          <p className="mt-1">
            Si no puedes entrar, es un problema nuestro y no hace falta que hagas nada.
            {fetchedAt
              ? ` Lo de abajo es lo último que supimos, el ${formatSpainDateTime(fetchedAt)}.`
              : ''}
          </p>
        </div>
      )}

      <div role="status" className={`rounded-md border px-4 py-4 text-sm ${TONE[tone]}`}>
        <p className="text-base font-medium">
          {tone === 'unknown' ? 'No podemos comprobar el estado' : SERVICE_STATUS_LABELS[tone]}
        </p>
        {data && data.status !== 'ok' && (
          <>
            <p className="mt-1 text-xs opacity-80">Desde el {formatSpainDateTime(data.since)}</p>
            <div className="mt-3">
              {data.current?.updates.length ? (
                <ServiceTimeline updates={data.current.updates} />
              ) : (
                data.message && <p className="whitespace-pre-wrap">{data.message}</p>
              )}
            </div>
          </>
        )}
      </div>

      {maintenances.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Mantenimiento programado</h2>
          <ul className="space-y-2">
            {maintenances.map((m) => (
              <li key={m.startsAt} className="rounded-md border bg-card px-4 py-3 text-sm">
                <p className="font-medium">
                  {m.inProgress ? 'En marcha' : 'Previsto'}{' '}
                  {maintenanceWindowText(m.startsAt, m.endsAt)} (hora de España)
                </p>
                <p className="mt-1 whitespace-pre-wrap break-words">{m.message}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Incidencias anteriores</h2>
          {data.recent.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Ninguna en los últimos {PUBLIC_STATUS_HISTORY_DAYS} días.
            </p>
          ) : (
            <ul className="space-y-3">
              {data.recent.map((i) => (
                <li
                  key={i.startedAt}
                  className="space-y-2 rounded-md border bg-card px-4 py-3 text-sm"
                >
                  <p className="font-medium">
                    {SERVICE_STATUS_LABELS[i.status]} del {formatSpainDateTime(i.startedAt)}
                    {i.resolvedAt ? ` al ${formatSpainDateTime(i.resolvedAt)}` : ''}
                  </p>
                  <ServiceTimeline updates={i.updates} />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
