import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  PlanImpactDto,
  PlanImpactRequestInput,
  PriceChangeDetailDto,
  PriceChangeDto,
  PriceChangeKind,
  PriceChangePreviewDto,
  SchedulePriceChangeInput,
} from '@storageos/shared';

/**
 * Cambios de precio del catálogo para quien ya tiene el plan o el extra (con
 * fecha y aviso) y el impacto de editar un plan (mejora 5 de «Catálogo y
 * precios»).
 */
const KEY = ['admin', 'price-changes'] as const;

export function usePriceChanges(kind: PriceChangeKind, itemId: string | null) {
  return useQuery({
    queryKey: [...KEY, 'list', kind, itemId] as const,
    enabled: !!itemId,
    // Los avisos salen en segundo plano: se refresca mientras queden por enviar.
    refetchInterval: (q) => (q.state.data?.some((c) => c.notices.pending > 0) ? 3000 : false),
    queryFn: () =>
      adminApiFetch<PriceChangeDto[]>(
        `/admin/catalog/price-changes?kind=${kind}&itemId=${encodeURIComponent(itemId ?? '')}`,
      ),
  });
}

export function usePriceChangeDetail(id: string | null) {
  return useQuery({
    queryKey: [...KEY, 'detail', id] as const,
    enabled: !!id,
    queryFn: () => adminApiFetch<PriceChangeDetailDto>(`/admin/catalog/price-changes/${id}`),
  });
}

/** A quién afectaría llevar el precio del catálogo a los actuales. */
export function usePriceChangePreview(kind: PriceChangeKind, itemId: string | null) {
  return useQuery({
    queryKey: [...KEY, 'preview', kind, itemId] as const,
    enabled: !!itemId,
    queryFn: () =>
      adminApiFetch<PriceChangePreviewDto>('/admin/catalog/price-changes/preview', {
        method: 'POST',
        json: { kind, itemId },
      }),
  });
}

export function useSchedulePriceChange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SchedulePriceChangeInput) =>
      adminApiFetch<PriceChangeDto>('/admin/catalog/price-changes', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useCancelPriceChange() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PriceChangeDto>(`/admin/catalog/price-changes/${id}/cancel`, {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useRetryPriceChangeStripe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<PriceChangeDetailDto>(`/admin/catalog/price-changes/${id}/stripe-retry`, {
        method: 'POST',
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Impacto de editar un plan antes de guardar (solo si cambia algo que lo tenga). */
export function usePlanImpact(planId: string | null, input: PlanImpactRequestInput | null) {
  return useQuery({
    queryKey: ['admin', 'plan-impact', planId, input] as const,
    enabled: !!planId && !!input,
    queryFn: () =>
      adminApiFetch<PlanImpactDto>(`/admin/plans/${planId}/impact`, {
        method: 'POST',
        json: input,
      }),
  });
}
