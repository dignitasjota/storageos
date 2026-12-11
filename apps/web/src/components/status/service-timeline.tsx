import { formatSpainDateTime, type ServiceIncidentUpdateDto } from '@storageos/shared';

const UPDATE_LABELS: Record<ServiceIncidentUpdateDto['status'], string> = {
  ok: 'Resuelto',
  degraded: 'Funcionamiento degradado',
  incident: 'Incidencia',
};

/** Lo publicado en una incidencia, lo más reciente primero. */
export function ServiceTimeline({ updates }: { updates: ServiceIncidentUpdateDto[] }) {
  return (
    <ol className="space-y-2 border-l pl-3">
      {updates.map((u) => (
        <li key={`${u.at}-${u.status}`}>
          <p className="text-xs opacity-80">
            {formatSpainDateTime(u.at)} · {UPDATE_LABELS[u.status]}
          </p>
          {u.message && <p className="whitespace-pre-wrap break-words">{u.message}</p>}
        </li>
      ))}
    </ol>
  );
}
