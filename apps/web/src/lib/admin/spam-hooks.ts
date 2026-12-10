'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { PlatformContactMessagesPageDto } from '@storageos/shared';

import { adminApiFetch } from '@/lib/admin/api';

const KEY = ['admin', 'platform', 'contact-spam'] as const;

export function useSpamMessages() {
  return useQuery({
    queryKey: KEY,
    queryFn: () =>
      adminApiFetch<PlatformContactMessagesPageDto>('/admin/platform/contact/messages?spam=true'),
  });
}

export function useNotSpam() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch(`/admin/platform/contact/messages/${id}/not-spam`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useDeleteSpamMessage() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch(`/admin/platform/contact/messages/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
}
