import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type {
  ApiKeyDto,
  ApiKeyWithPlaintextDto,
  CreateApiKeyInput,
  CreateWebhookInput,
  TestWebhookInput,
  UpdateWebhookInput,
  WebhookDeliveryDto,
  WebhookDto,
  WebhookRetryAllResultDto,
  WebhookTestResultDto,
  WebhookWithSecretDto,
} from '@storageos/shared';

// -------------------- API keys --------------------

export const apiKeysKey = ['settings', 'api-keys'] as const;

export function useApiKeys() {
  return useQuery({
    queryKey: apiKeysKey,
    queryFn: () => apiFetch<ApiKeyDto[]>('/settings/api-keys'),
  });
}

export function useCreateApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateApiKeyInput) =>
      apiFetch<ApiKeyWithPlaintextDto>('/settings/api-keys', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: apiKeysKey }),
  });
}

export function useRevokeApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ApiKeyDto>(`/settings/api-keys/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: apiKeysKey }),
  });
}

export function useRotateApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ApiKeyWithPlaintextDto>(`/settings/api-keys/${id}/rotate`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: apiKeysKey }),
  });
}

// -------------------- Webhooks --------------------

export const webhooksKey = ['settings', 'webhooks'] as const;

export function useWebhooks() {
  return useQuery({
    queryKey: webhooksKey,
    queryFn: () => apiFetch<WebhookDto[]>('/settings/webhooks'),
    // Con uno en pausa se está pendiente de que la prueba lo reactive.
    refetchInterval: (query) => (query.state.data?.some((w) => w.pausedAt) ? 10_000 : false),
  });
}

export function useCreateWebhook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateWebhookInput) =>
      apiFetch<WebhookWithSecretDto>('/settings/webhooks', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: webhooksKey }),
  });
}

export function useUpdateWebhook(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWebhookInput) =>
      apiFetch<WebhookDto>(`/settings/webhooks/${id}`, { method: 'PATCH', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: webhooksKey }),
  });
}

/** Envío de prueba: queda en la lista de envíos del webhook. */
export function useSendWebhookTest(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: TestWebhookInput) =>
      apiFetch<WebhookTestResultDto>(`/settings/webhooks/${id}/test`, {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['settings', 'webhooks', id, 'deliveries'] }),
  });
}

export function useRevokeWebhook() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<WebhookDto>(`/settings/webhooks/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: webhooksKey }),
  });
}

export function useRotateWebhookSecret() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<WebhookWithSecretDto>(`/settings/webhooks/${id}/rotate-secret`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: webhooksKey }),
  });
}

export interface WebhookDeliveriesFilters {
  status?: 'pending' | 'success' | 'failed';
  /** Día `YYYY-MM-DD` (en la zona del negocio). */
  fromDate?: string;
  /** Día `YYYY-MM-DD` incluido (en la zona del negocio). */
  toDate?: string;
  limit?: number;
}

export function webhookDeliveriesKey(
  webhookId: string | null,
  filters: WebhookDeliveriesFilters = {},
) {
  return ['settings', 'webhooks', webhookId, 'deliveries', filters] as const;
}

type WebhookDeliveriesPage = {
  items: WebhookDeliveryDto[];
  nextCursor: string | null;
  /** Cuántos días se guardan los envíos. */
  retentionDays?: number;
};

/** Entregas de un webhook, por páginas: «Cargar más» añade sin vaciar la lista. */
export function useWebhookDeliveries(
  webhookId: string | null,
  filters: WebhookDeliveriesFilters = {},
) {
  return useInfiniteQuery({
    enabled: !!webhookId,
    queryKey: webhookDeliveriesKey(webhookId, filters),
    initialPageParam: '' as string,
    getNextPageParam: (last: WebhookDeliveriesPage) => last.nextCursor ?? undefined,
    // Mientras haya envíos en curso (una prueba recién mandada, reintentos),
    // la lista se refresca sola.
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.items.some((d) => d.status === 'pending'))
        ? 5000
        : false,
    queryFn: ({ pageParam }): Promise<WebhookDeliveriesPage> => {
      const params = new URLSearchParams();
      params.set('limit', String(filters.limit ?? 50));
      if (filters.status) params.set('status', filters.status);
      if (filters.fromDate) params.set('fromDate', filters.fromDate);
      if (filters.toDate) params.set('toDate', filters.toDate);
      if (pageParam) params.set('cursor', pageParam);
      return apiFetch<WebhookDeliveriesPage>(
        `/settings/webhooks/${webhookId}/deliveries?${params.toString()}`,
      );
    },
  });
}

export function useRetryWebhookDelivery(webhookId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (deliveryId: string) =>
      apiFetch<{ queued: true }>(`/settings/webhooks/${webhookId}/deliveries/${deliveryId}/retry`, {
        method: 'POST',
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ['settings', 'webhooks', webhookId, 'deliveries'] }),
  });
}

export function useRetryFailedWebhookDeliveries(webhookId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<WebhookRetryAllResultDto>(
        `/settings/webhooks/${webhookId}/deliveries/retry-failed`,
        { method: 'POST' },
      ),
    // La lista (cuántos fallidos quedan) y sus envíos.
    onSuccess: () => qc.invalidateQueries({ queryKey: webhooksKey }),
  });
}
