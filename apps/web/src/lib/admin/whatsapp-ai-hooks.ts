import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminTenantWhatsappAiDto,
  PlatformWhatsappAiDto,
  TestWhatsappAiInput,
  UpdateAdminTenantWhatsappAiInput,
  UpdatePlatformWhatsappAiInput,
  WhatsappAiCostsDto,
  WhatsappAiTenantRowDto,
  WhatsappAiTestResultDto,
} from '@storageos/shared';

const platformKey = ['admin', 'whatsapp-ai'] as const;

/** IA del asistente de WhatsApp de la plataforma. */
export function useAdminWhatsappAi() {
  return useQuery({
    queryKey: platformKey,
    queryFn: () => adminApiFetch<PlatformWhatsappAiDto>('/admin/whatsapp-ai'),
  });
}

export function useUpdateAdminWhatsappAi() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdatePlatformWhatsappAiInput) =>
      adminApiFetch<PlatformWhatsappAiDto>('/admin/whatsapp-ai', { method: 'PUT', json: input }),
    // También cambian el coste y la lista (precios, cambio y límite general).
    onSuccess: async (data) => {
      await qc.invalidateQueries({ queryKey: platformKey });
      qc.setQueryData(platformKey, data);
    },
  });
}

/** Coste y consumo del mes de la IA de la plataforma. */
export function useAdminWhatsappAiCosts() {
  return useQuery({
    queryKey: [...platformKey, 'costs'] as const,
    queryFn: () => adminApiFetch<WhatsappAiCostsDto>('/admin/whatsapp-ai/costs'),
  });
}

/** Negocios que usan WhatsApp. */
export function useAdminWhatsappAiTenants() {
  return useQuery({
    queryKey: [...platformKey, 'tenants'] as const,
    queryFn: () => adminApiFetch<WhatsappAiTenantRowDto[]>('/admin/whatsapp-ai/tenants'),
  });
}

/** Cambiar modo o límite de un negocio desde la lista. */
export function useUpdateWhatsappAiTenantRow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, ...input }: UpdateAdminTenantWhatsappAiInput & { tenantId: string }) =>
      adminApiFetch<AdminTenantWhatsappAiDto>(`/admin/tenants/${tenantId}/whatsapp-ai`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: async (data, { tenantId }) => {
      qc.setQueryData(['admin', 'tenants', tenantId, 'whatsapp-ai'], data);
      await qc.invalidateQueries({ queryKey: platformKey });
    },
  });
}

export function useTestAdminWhatsappAi() {
  return useMutation({
    mutationFn: (input: TestWhatsappAiInput) =>
      adminApiFetch<WhatsappAiTestResultDto>('/admin/whatsapp-ai/test', {
        method: 'POST',
        json: input,
      }),
  });
}

/** IA de WhatsApp de un tenant (modo y límite). */
export function useAdminTenantWhatsappAi(tenantId: string) {
  return useQuery({
    queryKey: ['admin', 'tenants', tenantId, 'whatsapp-ai'] as const,
    queryFn: () =>
      adminApiFetch<AdminTenantWhatsappAiDto>(`/admin/tenants/${tenantId}/whatsapp-ai`),
  });
}

export function useUpdateAdminTenantWhatsappAi(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAdminTenantWhatsappAiInput) =>
      adminApiFetch<AdminTenantWhatsappAiDto>(`/admin/tenants/${tenantId}/whatsapp-ai`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(['admin', 'tenants', tenantId, 'whatsapp-ai'], data),
  });
}
