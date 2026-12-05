import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import { saasSubscriptionKey } from './hooks';

import type {
  BillingCycle,
  SelfPlanChangePreviewDto,
  TenantSubscriptionDto,
} from '@storageos/shared';

/**
 * Vista previa del cambio de plan o de periodicidad del propio tenant (mejora 4
 * de «Catálogo y precios»): la cuota de hoy y la del plan nuevo, desde cuándo,
 * qué gana y qué pierde, y si algo lo impide.
 */
export function useSelfPlanChangePreview(
  target: { planId: string; billingCycle: BillingCycle } | null,
) {
  return useQuery({
    queryKey: [
      'saas-billing',
      'plan-change-preview',
      target?.planId,
      target?.billingCycle,
    ] as const,
    enabled: !!target,
    staleTime: 0,
    queryFn: () =>
      apiFetch<SelfPlanChangePreviewDto>(
        `/settings/saas-billing/change-plan/preview?planId=${target!.planId}&billingCycle=${target!.billingCycle}`,
      ),
  });
}

/** Anula la bajada de plan programada al final del periodo pagado (decisión M6). */
export function useCancelScheduledPlanChange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<TenantSubscriptionDto>('/settings/saas-billing/change-plan/scheduled', {
        method: 'DELETE',
      }),
    onSuccess: (data) => {
      qc.setQueryData(saasSubscriptionKey, data);
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'plan-change-preview'] });
      void qc.invalidateQueries({ queryKey: ['saas-billing', 'redsys'] });
    },
  });
}
