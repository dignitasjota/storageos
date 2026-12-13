import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminWebhookRetentionDto,
  AdminWebhooksHealthDto,
  AdminWebhookStorageDto,
  UpdateWebhookRetentionInput,
} from '@storageos/shared';

export function useAdminWebhooksHealth() {
  return useQuery({
    queryKey: ['admin', 'webhooks', 'health'],
    queryFn: () => adminApiFetch<AdminWebhooksHealthDto>('/admin/webhooks/health'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
}

/** Cuelga de la clave de la limpieza: tras borrar se vuelve a pedir. */
export function useAdminWebhookStorage() {
  return useQuery({
    queryKey: ['admin', 'webhooks-cleanup', 'storage'],
    queryFn: () => adminApiFetch<AdminWebhookStorageDto>('/admin/webhooks-cleanup/storage'),
    staleTime: 30_000,
  });
}

export function useUpdateWebhookRetention() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWebhookRetentionInput) =>
      adminApiFetch<AdminWebhookRetentionDto>('/admin/webhooks-cleanup/retention', {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin', 'webhooks-cleanup'] }),
  });
}
