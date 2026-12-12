/**
 * Página pública de estado. No lleva datos de ningún negocio ni de quién
 * publica: solo lo que el super admin escribe para que se lea.
 */
import { maintenancePhase, type PublicMaintenanceDto } from './maintenance';

import type { ServiceIncidentUpdateDto, ServiceStatusValue } from './support';

export interface PublicServiceIncidentDto {
  status: Exclude<ServiceStatusValue, 'ok'>;
  startedAt: string;
  resolvedAt: string | null;
  /** Cronología, la más reciente primero. */
  updates: ServiceIncidentUpdateDto[];
}

export interface PublicServiceStatusDto {
  status: ServiceStatusValue;
  message: string | null;
  since: string;
  /** La incidencia en curso. */
  current: PublicServiceIncidentDto | null;
  /** Resueltas en los últimos 90 días. */
  recent: PublicServiceIncidentDto[];
  maintenances: PublicMaintenanceDto[];
}

/** Días de historial que enseña la página pública. */
export const PUBLIC_STATUS_HISTORY_DAYS = 90;

/** Los que aún no han terminado (la copia guardada puede ser de hace un rato). */
export function pendingMaintenances(
  list: PublicMaintenanceDto[],
  now = new Date(),
): (PublicMaintenanceDto & { inProgress: boolean })[] {
  return list
    .map((m) => ({ ...m, phase: maintenancePhase({ ...m, announceFrom: new Date(0) }, now) }))
    .filter((m) => m.phase !== 'done')
    .map(({ phase, ...m }) => ({ ...m, inProgress: phase === 'in_progress' }));
}

export interface LastGoodResult<T> {
  /** Lo último que se pudo leer (null si nunca se ha podido). */
  data: T | null;
  /** La última comprobación ha ido bien. */
  reachable: boolean;
  /** Cuándo se leyó `data`. */
  fetchedAt: string | null;
}

/**
 * Caché que conserva la última respuesta buena: si la fuente falla, se sigue
 * enseñando, diciendo que no se ha podido comprobar. Con muchas visitas a la
 * vez solo se pregunta una vez cada `ttlMs` (`retryMs` tras un fallo).
 */
export function createLastGoodCache<T>(
  load: () => Promise<T>,
  options: { ttlMs: number; retryMs: number; now?: () => number },
): () => Promise<LastGoodResult<T>> {
  const now = options.now ?? Date.now;
  let good: { data: T; at: number } | null = null;
  let reachable = false;
  let nextTry = 0;
  let pending: Promise<void> | null = null;
  const result = (): LastGoodResult<T> => ({
    data: good?.data ?? null,
    reachable,
    fetchedAt: good ? new Date(good.at).toISOString() : null,
  });
  return async () => {
    if (now() >= nextTry) {
      pending ??= load()
        .then((data) => {
          good = { data, at: now() };
          reachable = true;
          nextTry = now() + options.ttlMs;
        })
        .catch(() => {
          reachable = false;
          nextTry = now() + options.retryMs;
        })
        .finally(() => {
          pending = null;
        });
      await pending;
    }
    return result();
  };
}
