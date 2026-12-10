import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AiConnectionTestDto,
  AiCostReportDto,
  AiModelListDto,
  AiSettingsChangeDto,
  AiUsageDto,
  PlatformAiSettingsDto,
  PlatformAiUsageDto,
  TestAiPromptInput,
  UpdatePlatformAiSettingsInput,
  UpdateTenantAiLimitInput,
} from '@storageos/shared';

const settingsKey = ['admin', 'ai-settings'] as const;
const usageKey = ['admin', 'ai-settings', 'usage'] as const;
const modelsKey = ['admin', 'ai-settings', 'models'] as const;
const historyKey = ['admin', 'ai-settings', 'history'] as const;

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
      // La insignia del aviso de gasto depende de los ajustes; la lista de
      // modelos, de la clave; y queda una entrada en el historial.
      void qc.invalidateQueries({ queryKey: usageKey });
      void qc.invalidateQueries({ queryKey: modelsKey });
      void qc.invalidateQueries({ queryKey: historyKey });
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

/** Coste y margen de un mes (AAAA-MM). */
export function useAdminAiReport(month: string) {
  return useQuery({
    queryKey: ['admin', 'ai-settings', 'report', month] as const,
    queryFn: () => adminApiFetch<AiCostReportDto>(`/admin/ai-settings/report?month=${month}`),
  });
}

/** Modelos que se pueden elegir (de Anthropic, o la lista de respaldo). */
export function useAdminAiModels() {
  return useQuery({
    queryKey: modelsKey,
    queryFn: () => adminApiFetch<AiModelListDto>('/admin/ai-settings/models'),
    staleTime: 10 * 60_000,
  });
}

export function useAdminAiHistory() {
  return useQuery({
    queryKey: historyKey,
    queryFn: () => adminApiFetch<AiSettingsChangeDto[]>('/admin/ai-settings/history'),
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
