'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { adminApiFetch } from './api';

import type {
  ProductUpdateStatsDto,
  ProductUpdatesDigestAudienceDto,
  ProductUpdatesDigestOverviewDto,
  ProductUpdatesDigestPreviewDto,
  ProductUpdatesDigestResultDto,
  ProductUpdatesDigestTestResultDto,
} from '@storageos/shared';

const DIGEST_KEY = ['admin', 'product-updates', 'digest'] as const;

/** Estado del resumen mensual (mes anterior) y su historial de envíos. */
export function useProductUpdatesDigest() {
  return useQuery({
    queryKey: [...DIGEST_KEY, 'overview'],
    queryFn: () => adminApiFetch<ProductUpdatesDigestOverviewDto>('/admin/product-updates/digest'),
    refetchInterval: 60_000,
  });
}

/** El correo del resumen de un mes (AAAA-MM; vacío = el mes anterior). */
export function useProductUpdatesDigestPreview(month: string, enabled: boolean) {
  return useQuery({
    queryKey: [...DIGEST_KEY, 'preview', month],
    queryFn: () =>
      adminApiFetch<ProductUpdatesDigestPreviewDto>(
        `/admin/product-updates/digest/preview${month ? `?month=${month}` : ''}`,
      ),
    enabled,
  });
}

/** A quién llegaría y quién queda fuera (y por qué). */
export function useProductUpdatesDigestAudience(month: string, enabled: boolean) {
  return useQuery({
    queryKey: [...DIGEST_KEY, 'audience', month],
    queryFn: () =>
      adminApiFetch<ProductUpdatesDigestAudienceDto>(
        `/admin/product-updates/digest/audience${month ? `?month=${month}` : ''}`,
      ),
    enabled,
  });
}

/** «Enviarme una prueba» del resumen. */
export function useSendProductUpdatesDigestTest() {
  return useMutation({
    mutationFn: (month: string) =>
      adminApiFetch<ProductUpdatesDigestTestResultDto>('/admin/product-updates/digest/test', {
        method: 'POST',
        json: month ? { month } : {},
      }),
  });
}

/** «Enviar el resumen ahora» (mes anterior, a quien aún no lo tenga). */
export function useSendProductUpdatesDigest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      adminApiFetch<ProductUpdatesDigestResultDto>('/admin/product-updates/digest/send', {
        method: 'POST',
      }),
    onSettled: () => void qc.invalidateQueries({ queryKey: DIGEST_KEY }),
  });
}

/** Cifras de una novedad (lectores, clics, pruebas y extras contratados). */
export function useProductUpdateStats(id: string | null) {
  return useQuery({
    queryKey: ['admin', 'product-updates', 'stats', id],
    queryFn: () => adminApiFetch<ProductUpdateStatsDto>(`/admin/product-updates/${id}/stats`),
    enabled: !!id,
  });
}
