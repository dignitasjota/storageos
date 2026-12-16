'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { UpdateWebAnalyticsInput, WebAnalyticsSettingsDto } from '@storageos/shared';

import { apiFetch } from '@/lib/auth/api';

const webAnalyticsKey = ['settings', 'tenant', 'web-analytics'] as const;

export function useWebAnalyticsSettings() {
  return useQuery({
    queryKey: webAnalyticsKey,
    queryFn: () => apiFetch<WebAnalyticsSettingsDto>('/settings/tenant/web-analytics'),
  });
}

export function useUpdateWebAnalytics() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWebAnalyticsInput) =>
      apiFetch<WebAnalyticsSettingsDto>('/settings/tenant/web-analytics', {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: (data) => {
      qc.setQueryData(webAnalyticsKey, data);
      // El ID de medición también sale en los ajustes de marca (clave del servidor).
      void qc.invalidateQueries({ queryKey: ['settings', 'tenant', 'branding'] });
    },
  });
}
