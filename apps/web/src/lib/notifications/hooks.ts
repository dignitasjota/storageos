import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type { NotificationListDto } from '@storageos/shared';

const notificationsKey = ['notifications'] as const;

export function useNotifications(limit = 20) {
  return useQuery({
    queryKey: [...notificationsKey, limit],
    queryFn: () => apiFetch<NotificationListDto>(`/notifications?limit=${limit}`),
    // Al pedir más no se vacía la lista mientras llega.
    placeholderData: keepPreviousData,
    // Sondeo ligero para que el badge se actualice sin recargar.
    refetchInterval: 60_000,
  });
}

export function useMarkNotificationRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: notificationsKey }),
  });
}

export function useMarkAllNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>('/notifications/read-all', { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: notificationsKey }),
  });
}
