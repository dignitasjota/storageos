'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  AdminAlertChannelStatusDto,
  AdminAlertChannelTestDto,
  AdminAlertDeliveryDto,
  PlatformAlertHistoryPageDto,
  UpdateAdminAlertDeliveryInput,
} from '@storageos/shared';

import { adminApiFetch } from '@/lib/admin/api';

const DELIVERY_KEY = ['admin', 'platform-alerts', 'delivery'] as const;
const CHANNELS_KEY = ['admin', 'platform-alerts', 'channels'] as const;

export function useAlertDelivery() {
  return useQuery({
    queryKey: DELIVERY_KEY,
    queryFn: () => adminApiFetch<AdminAlertDeliveryDto>('/admin/platform-alerts/delivery'),
  });
}

export function useUpdateAlertDelivery() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAdminAlertDeliveryInput) =>
      adminApiFetch<AdminAlertDeliveryDto>('/admin/platform-alerts/delivery', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(DELIVERY_KEY, data),
  });
}

export function useAlertChannels() {
  return useQuery({
    queryKey: CHANNELS_KEY,
    queryFn: () => adminApiFetch<AdminAlertChannelStatusDto[]>('/admin/platform-alerts/channels'),
  });
}

export function useTestAlertChannels() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<AdminAlertChannelTestDto[]>('/admin/platform-alerts/channels/test', {
        method: 'POST',
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['admin', 'platform-alerts'] }),
  });
}

export function useAlertHistory(filters: { kind: string; channel: string; failed: boolean }) {
  return useInfiniteQuery({
    // Bajo la raíz del historial: los envíos a mano lo refrescan.
    queryKey: ['admin', 'platform-alerts', 'log', filters] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams();
      if (filters.kind) qs.set('kind', filters.kind);
      if (filters.channel) qs.set('channel', filters.channel);
      if (filters.failed) qs.set('failed', '1');
      if (pageParam) qs.set('cursor', pageParam);
      return adminApiFetch<PlatformAlertHistoryPageDto>(
        `/admin/platform-alerts/history?${qs.toString()}`,
      );
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
