import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AiConnectionTestDto,
  AiUsageDto,
  PlatformAiSettingsDto,
  PlatformAiUsageDto,
  TestAiPromptInput,
  UpdatePlatformAiSettingsInput,
  UpdateTenantAiLimitInput,
} from '@storageos/shared';

const settingsKey = ['admin', 'ai-settings'] as const;
const usageKey = ['admin', 'ai-settings', 'usage'] as const;

/** Clave, modelo y límites del asistente IA del panel. */
export function useAdminAiSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: () => adminApiFetch<PlatformAiSettingsDto>('/admin/ai-settings'),
  });
}

export function useUpdateAdminAiSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformAiSettingsInput) =>
      adminApiFetch<PlatformAiSettingsDto>('/admin/ai-settings', { method: 'PUT', json: input }),
    onSuccess: (data) => {
      qc.setQueryData(settingsKey, data);
      // La insignia del aviso de gasto depende de los ajustes.
      void qc.invalidateQueries({ queryKey: usageKey });
    },
  });
}

export function useTestAdminAiSettings() {
  return useMutation({
    mutationFn: (input: TestAiPromptInput) =>
      adminApiFetch<AiConnectionTestDto>('/admin/ai-settings/test', {
        method: 'POST',
        json: input,
      }),
  });
}

/** Uso y coste del mes con la clave de la plataforma. */
export function useAdminAiUsage() {
  return useQuery({
    queryKey: usageKey,
    queryFn: () => adminApiFetch<PlatformAiUsageDto>('/admin/ai-settings/usage'),
  });
}

/** Consultas del asistente IA de un tenant este mes. */
export function useAdminTenantAiUsage(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'ai-usage'] as const,
    queryFn: () => adminApiFetch<AiUsageDto>(`/admin/tenants/${tenantId}/ai-usage`),
  });
}

export function useUpdateAdminTenantAiLimit(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateTenantAiLimitInput) =>
      adminApiFetch<AiUsageDto>(`/admin/tenants/${tenantId}/ai-usage`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'tenants', tenantId, 'ai-usage'], data),
  });
}
