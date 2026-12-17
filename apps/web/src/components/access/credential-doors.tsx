'use client';

import { type AccessCodeDoorDto } from '@storageos/shared';

import { useCredentialDoors } from '@/lib/access/hooks';
import { formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';

function describe(d: AccessCodeDoorDto): string {
  switch (d.state) {
    case 'active':
      return d.since ? `Activo desde el ${formatDateTime(d.since)}` : 'Activo';
    case 'scheduled':
      return 'Se activará a su hora';
    case 'failed':
      return `La puerta lo ha rechazado${d.error ? `: ${d.error}` : ''}`;
    case 'unsupported':
      return 'Esta puerta no lee este tipo de acceso';
    case 'removing':
      return `Aún abre: se está quitando${waiting(d)}`;
    default:
      return `En espera${waiting(d) || ': en camino'}`;
  }
}

function waiting(d: AccessCodeDoorDto): string {
  if (d.reason === 'gateway_offline') return ' (el gateway no tiene conexión)';
  if (d.reason === 'controller_offline') return ' (la controladora no responde)';
  return '';
}

const DOT: Record<AccessCodeDoorDto['state'], string> = {
  active: 'bg-emerald-500',
  waiting: 'bg-amber-500',
  scheduled: 'bg-sky-500',
  failed: 'bg-red-500',
  removing: 'bg-amber-500',
  unsupported: 'bg-slate-400',
};

/** En qué puertas está ya un acceso. Sin puertas de gateway no hay nada que enseñar. */
export function CredentialDoors({ id, empty }: { id: string; empty?: string }) {
  const doors = useCredentialDoors(id);
  if (doors.isError && !doors.data) {
    return <p className="text-xs text-destructive">No se ha podido saber en qué puertas está.</p>;
  }
  if (!doors.data) return null;
  if (doors.data.length === 0) {
    return empty ? <p className="text-sm text-muted-foreground">{empty}</p> : null;
  }
  return (
    <ul className="space-y-1 text-xs">
      {doors.data.map((d) => (
        <li key={d.deviceId} className="flex items-start gap-2">
          <span
            className={cn('mt-1 size-2 shrink-0 rounded-full', DOT[d.state])}
            aria-hidden="true"
          />
          <span>
            <span className="font-medium">{d.doorName}</span>
            <span className="text-muted-foreground"> · {describe(d)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
