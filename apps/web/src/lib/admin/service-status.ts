import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminMaintenanceDto,
  AdminServiceStatusDto,
  CorrectServiceIncidentInput,
  MaintenanceInput,
  ServiceIncidentPageDto,
  UpdateServiceStatusInput,
} from '@storageos/shared';

const key = ['admin', 'service-status'] as const;

/** Estado del servicio que ven los negocios en Soporte, con el historial de incidencias. */
export function useAdminServiceStatus(options: { refetchInterval?: number } = {}) {
  return useQuery({
    queryKey: key,
    queryFn: () => adminApiFetch<AdminServiceStatusDto>('/admin/service-status'),
    ...options,
  });
}

/** Incidencias anteriores a las que trae el estado («Ver más»). */
export function useOlderServiceIncidents(cursor: string | null) {
  return useInfiniteQuery({
    queryKey: [...key, 'incidents', cursor] as const,
    queryFn: ({ pageParam }: { pageParam: string }) =>
      adminApiFetch<ServiceIncidentPageDto>(`/admin/service-status/incidents?cursor=${pageParam}`),
    initialPageParam: cursor ?? '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Solo se pide al pulsar.
    enabled: false,
  });
}

export function useUpdateServiceStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateServiceStatusInput) =>
      adminApiFetch<AdminServiceStatusDto>('/admin/service-status', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      // El banner de la incidencia sale, cambia o se retira con el estado.
      void qc.invalidateQueries({ queryKey: ['admin', 'platform', 'banners'] });
    },
    // Otra persona publicó antes: se trae lo suyo para poder verlo.
    onError: () => void qc.invalidateQueries({ queryKey: key, exact: true }),
  });
}

/** Tras tocar el estado, las horas o un mantenimiento: la pantalla y los banners. */
function useRefreshStatus() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['admin', 'platform', 'banners'] });
  };
}

export function useCorrectServiceIncident() {
  const refresh = useRefreshStatus();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: CorrectServiceIncidentInput }) =>
      adminApiFetch<AdminServiceStatusDto>(`/admin/service-status/incidents/${id}`, {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: refresh,
  });
}

export function useSaveMaintenance() {
  const refresh = useRefreshStatus();
  return useMutation({
    mutationFn: ({ id, input }: { id?: string; input: MaintenanceInput }) =>
      adminApiFetch<AdminMaintenanceDto>(
        id ? `/admin/service-status/maintenances/${id}` : '/admin/service-status/maintenances',
        { method: id ? 'PUT' : 'POST', json: input },
      ),
    onSuccess: refresh,
  });
}

export function useMaintenanceAction() {
  const refresh = useRefreshStatus();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'finish' | 'cancel' }) =>
      adminApiFetch<AdminMaintenanceDto>(`/admin/service-status/maintenances/${id}/${action}`, {
        method: 'POST',
      }),
    onSettled: refresh,
  });
}
