import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  MyTelegramDto,
  NoticeGroup,
  TelegramLinkDto,
  TenantTelegramDto,
  UpdateTenantTelegramInput,
} from '@storageos/shared';

import { apiFetch } from '@/lib/auth/api';

const MINE = ['me', 'telegram'];
const SETTINGS = ['settings', 'telegram'];

/** `waiting`: se ha abierto el enlace y se espera a que el bot confirme. */
export function useMyTelegram(waiting = false) {
  return useQuery({
    queryKey: MINE,
    queryFn: () => apiFetch<MyTelegramDto>('/me/telegram'),
    refetchInterval: (q) => (waiting && !q.state.data?.linked ? 3000 : false),
  });
}

export function useMyTelegramLink() {
  return useMutation({
    mutationFn: () => apiFetch<TelegramLinkDto>('/me/telegram/link', { method: 'POST' }),
  });
}

export function useUnlinkMyTelegram() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>('/me/telegram', { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: MINE }),
  });
}

export function useTelegramSettings(waitingGroup = false) {
  return useQuery({
    queryKey: SETTINGS,
    queryFn: () => apiFetch<TenantTelegramDto>('/settings/telegram'),
    refetchInterval: (q) => (waitingGroup && !q.state.data?.group ? 3000 : false),
  });
}

export function useUpdateTelegramSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateTenantTelegramInput) =>
      apiFetch<TenantTelegramDto>('/settings/telegram', { method: 'PUT', json: input }),
    onSuccess: (data) => {
      queryClient.setQueryData(SETTINGS, data);
      void queryClient.invalidateQueries({ queryKey: MINE });
    },
  });
}

export function useTelegramGroupLink() {
  return useMutation({
    mutationFn: () =>
      apiFetch<TelegramLinkDto>('/settings/telegram/group-link', { method: 'POST' }),
  });
}

export function useUpdateTelegramGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ group, on }: { group: NoticeGroup; on: boolean }) =>
      apiFetch<TenantTelegramDto>('/settings/telegram/group', {
        method: 'PATCH',
        json: { telegram: { [group]: on } },
      }),
    onSuccess: (data) => queryClient.setQueryData(SETTINGS, data),
  });
}

export function useUnlinkTelegramGroup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<void>('/settings/telegram/group', { method: 'DELETE' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: SETTINGS }),
  });
}
