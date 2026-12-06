import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type { PendingLegalVersionDto, PlatformBannerListDto } from '@storageos/shared';

const bannersKey = ['platform-banners'] as const;

/**
 * Banners de la plataforma que le tocan al usuario, en orden y sin los que ya
 * ha cerrado (el cierre se guarda en el servidor: vale en todos sus
 * dispositivos).
 */
export function usePlatformBanners() {
  return useQuery({
    queryKey: bannersKey,
    queryFn: async () =>
      (await apiFetch<PlatformBannerListDto>('/platform-banner/list'))?.items ?? [],
    // Un aviso urgente debe verse pronto: se mira cada minuto y al volver a la pestaña.
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/** Cerrar un banner (para este usuario; en una sesión de soporte no se guarda). */
export function useDismissPlatformBanner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<null>(`/platform-banner/${id}/dismiss`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: bannersKey }),
  });
}

/** Textos legales de TrasterOS que el negocio tiene que aceptar. */
export function usePendingLegal() {
  return useQuery({
    queryKey: ['platform-legal-pending'] as const,
    queryFn: () => apiFetch<PendingLegalVersionDto[]>('/platform-legal-pending'),
    staleTime: 5 * 60_000,
  });
}

export function useAcceptLegal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<null>(`/platform-legal-pending/${versionId}/accept`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['platform-legal-pending'] }),
  });
}
