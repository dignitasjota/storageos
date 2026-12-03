'use client';

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  AdminPaymentPromiseDto,
  AdminPaymentPromisesDto,
  CreatePaymentPromiseInput,
  DunningHistoryDto,
  DunningHistoryQuery,
  DunningPreviewDto,
  DunningTemplateInput,
  DunningTemplateKind,
  DunningTemplatePreviewDto,
  DunningTemplatePreviewInput,
  DunningTemplatesDto,
  FiscalDataRequestResultDto,
} from '@storageos/shared';

/**
 * Herramientas de los recordatorios de impago: promesa de pago por tenant,
 * vista previa e historial del escalado, textos propios y «Pedir datos».
 */

// ------------------------------------------------------------- promesa de pago

export const paymentPromisesKey = (tenantId: string) =>
  ['admin', 'tenants', tenantId, 'payment-promise'] as const;

export function usePaymentPromises(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: paymentPromisesKey(tenantId),
    queryFn: () =>
      adminApiFetch<AdminPaymentPromisesDto>(`/admin/tenants/${tenantId}/payment-promise`),
    enabled,
  });
}

function invalidatePromise(qc: ReturnType<typeof useQueryClient>, tenantId: string) {
  void qc.invalidateQueries({ queryKey: paymentPromisesKey(tenantId) });
  void qc.invalidateQueries({ queryKey: ['admin', 'tenants', tenantId, 'account'] });
  void qc.invalidateQueries({ queryKey: ['admin', 'billing', 'receivables'] });
  void qc.invalidateQueries({ queryKey: ['admin', 'platform-dunning', 'preview'] });
}

export function useSetPaymentPromise(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePaymentPromiseInput) =>
      adminApiFetch<AdminPaymentPromiseDto>(`/admin/tenants/${tenantId}/payment-promise`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: () => invalidatePromise(qc, tenantId),
  });
}

export function useRemovePaymentPromise(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<void>(`/admin/tenants/${tenantId}/payment-promise`, { method: 'DELETE' }),
    onSuccess: () => invalidatePromise(qc, tenantId),
  });
}

// ------------------------------------------------------------- vista previa e historial

export function useDunningPreview(enabled = true) {
  return useQuery({
    queryKey: ['admin', 'platform-dunning', 'preview'] as const,
    queryFn: () => adminApiFetch<DunningPreviewDto>('/admin/platform-dunning/preview'),
    enabled,
  });
}

export type DunningHistoryFilters = Omit<DunningHistoryQuery, 'cursor' | 'limit'>;

export function useDunningHistory(filters: DunningHistoryFilters) {
  return useInfiniteQuery({
    queryKey: ['admin', 'platform-dunning', 'history', filters] as const,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(filters)) if (v) params.set(k, String(v));
      if (pageParam) params.set('cursor', pageParam);
      params.set('limit', '25');
      return adminApiFetch<DunningHistoryDto>(`/admin/platform-dunning/history?${params}`);
    },
    getNextPageParam: (last) => last.nextCursor,
  });
}

// ------------------------------------------------------------- textos propios

const templatesKey = ['admin', 'platform-dunning', 'templates'] as const;

export function useDunningTemplates() {
  return useQuery({
    queryKey: templatesKey,
    queryFn: () => adminApiFetch<DunningTemplatesDto>('/admin/platform-dunning/templates'),
  });
}

export function useSaveDunningTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, ...input }: DunningTemplateInput & { kind: DunningTemplateKind }) =>
      adminApiFetch<DunningTemplatesDto>(`/admin/platform-dunning/templates/${kind}`, {
        method: 'PUT',
        json: input,
      }),
    onSuccess: (data) => qc.setQueryData(templatesKey, data),
  });
}

export function useRestoreDunningTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (kind: DunningTemplateKind) =>
      adminApiFetch<DunningTemplatesDto>(`/admin/platform-dunning/templates/${kind}`, {
        method: 'DELETE',
      }),
    onSuccess: (data) => qc.setQueryData(templatesKey, data),
  });
}

export function usePreviewDunningTemplate() {
  return useMutation({
    mutationFn: (input: DunningTemplatePreviewInput) =>
      adminApiFetch<DunningTemplatePreviewDto>('/admin/platform-dunning/templates/preview', {
        method: 'POST',
        json: input,
      }),
  });
}

// ------------------------------------------------------------- datos fiscales

export function useRequestFiscalData() {
  return useMutation({
    mutationFn: (tenantId: string) =>
      adminApiFetch<FiscalDataRequestResultDto>(
        `/admin/platform-invoices/request-fiscal-data/${tenantId}`,
        { method: 'POST' },
      ),
  });
}
