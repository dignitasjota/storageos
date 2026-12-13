'use client';

import {
  maintenanceWindowText,
  pendingMaintenances,
  type LastGoodResult,
  type PublicServiceStatusDto,
} from '@storageos/shared';
import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';

/**
 * En la pantalla de acceso: si hay una incidencia, un mantenimiento o el
 * servidor no responde, se dice antes de que alguien crea que es su contraseña.
 */
export function LoginServiceNotice() {
  const [result, setResult] = useState<LastGoodResult<PublicServiceStatusDto> | null>(null);
  useEffect(() => {
    let alive = true;
    fetch('/api/service-status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: LastGoodResult<PublicServiceStatusDto> | null) => {
        if (alive) setResult(data);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  if (!result) return null;
  const data = result.data;
  const maintenance = data ? pendingMaintenances(data.maintenances)[0] : undefined;
  let text: string;
  if (data && data.status !== 'ok') {
    text =
      data.message ??
      (data.status === 'incident'
        ? 'Estamos con una incidencia.'
        : 'Algunas partes de TrasterOS no funcionan con normalidad.');
  } else if (!result.reachable) {
    text = 'Ahora mismo nuestro servidor no responde. Si no puedes entrar, es un problema nuestro.';
  } else if (maintenance) {
    text = `Mantenimiento ${maintenance.inProgress ? 'en marcha' : 'programado'} ${maintenanceWindowText(maintenance.startsAt, maintenance.endsAt)} (hora de España).`;
  } else {
    return null;
  }
  return (
    <div
      role="status"
      className="mb-4 flex w-full max-w-md items-start gap-3 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-200"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0 break-words">
        {text}{' '}
        <Link href="/estado" className="font-medium underline underline-offset-2">
          Ver el estado del servicio
        </Link>
      </p>
    </div>
  );
}
