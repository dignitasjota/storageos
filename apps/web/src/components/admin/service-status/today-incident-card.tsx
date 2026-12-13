'use client';

import { formatSpainDateTime, SERVICE_STATUS_LABELS, staleIncidentHours } from '@storageos/shared';
import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { useAdminServiceStatus } from '@/lib/admin/service-status';

/**
 * En «Hoy»: mientras haya una incidencia publicada se recuerda arriba, para que
 * no se quede puesta cuando ya está arreglada.
 */
export function TodayIncidentCard() {
  const status = useAdminServiceStatus({ refetchInterval: 60_000 });
  const s = status.data;
  if (!s || s.status === 'ok') return null;
  const stale = staleIncidentHours(s.updatedAt);
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950 dark:text-red-200"
    >
      <AlertTriangle className="size-4 shrink-0" />
      <div className="min-w-0 flex-1 basis-60">
        <p className="font-medium">
          Tienes publicada una incidencia: {SERVICE_STATUS_LABELS[s.status].toLowerCase()} desde el{' '}
          {formatSpainDateTime(s.since)}
        </p>
        <p className="break-words">
          {stale ? `Lleva ${stale} horas sin actualizarse. ` : ''}
          {s.message}
        </p>
      </div>
      <Button asChild size="sm" variant="outline">
        <Link href="/admin/service-status">Actualizar o resolver</Link>
      </Button>
    </div>
  );
}
