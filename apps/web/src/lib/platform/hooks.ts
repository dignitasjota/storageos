import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiFetch } from '../auth/api';

import type {
  LegalVersionContentDto,
  PendingLegalVersionDto,
  PlatformBannerListDto,
} from '@storageos/shared';

/** Lo invalida también el canal en vivo cuando cambia un banner. */
export const PLATFORM_BANNERS_KEY = ['platform-banners'] as const;
const bannersKey = PLATFORM_BANNERS_KEY;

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

// Versiones de banner ya anotadas como vistas en esta visita (una llamada por versión).
const reportedSeen = new Set<string>();

/**
 * Anota que el usuario ha visto el banner (cifras del panel admin): una vez por
 * versión del texto y por visita. En una sesión de soporte el servidor no lo
 * cuenta.
 */
export function reportBannerSeen(id: string, version: string): void {
  const key = `${id}:${version}`;
  if (reportedSeen.has(key)) return;
  reportedSeen.add(key);
  apiFetch<null>(`/platform-banner/${id}/seen`, { method: 'POST' }).catch(() =>
    reportedSeen.delete(key),
  );
}

/** Anota que el usuario ha pulsado el enlace del banner (sin esperar respuesta). */
export function reportBannerClick(id: string): void {
  apiFetch<null>(`/platform-banner/${id}/click`, { method: 'POST' }).catch(() => undefined);
}

/** Textos legales de TrasterOS que el negocio tiene que aceptar. */
export function usePendingLegal() {
  return useQuery({
    queryKey: ['platform-legal-pending'] as const,
    queryFn: () => apiFetch<PendingLegalVersionDto[]>('/platform-legal-pending'),
    staleTime: 5 * 60_000,
  });
}

/** El texto exacto de la versión que se va a aceptar. */
export function usePendingLegalText(versionId: string) {
  return useQuery({
    queryKey: ['platform-legal-text', versionId] as const,
    queryFn: () => apiFetch<LegalVersionContentDto>(`/platform-legal-pending/${versionId}`),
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
