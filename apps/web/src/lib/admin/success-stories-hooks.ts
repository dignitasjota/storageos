'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { compressImage } from '../images/compress';

import { adminApiFetch } from './api';

import type {
  ApplySuccessStoryMetricsInput,
  CreateSuccessStoryInput,
  SuccessStoryStatsDto,
  SuccessStoryStatsPeriod,
  SuccessStoryDto,
  SuccessStoryImageUploadDto,
  SuccessStoryPreviewDto,
  UpdateSuccessStoryInput,
} from '@storageos/shared';

/** Panel admin → Casos de éxito (trasteros.pro/casos-de-exito). */
const KEY = ['admin', 'platform', 'success-stories'] as const;

export function useAdminSuccessStories() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => adminApiFetch<SuccessStoryDto[]>('/admin/platform/success-stories'),
  });
}

export function useAdminSuccessStory(id: string) {
  return useQuery({
    queryKey: [...KEY, id],
    queryFn: () => adminApiFetch<SuccessStoryDto>(`/admin/platform/success-stories/${id}`),
  });
}

export function useCreateSuccessStory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSuccessStoryInput) =>
      adminApiFetch<SuccessStoryDto>('/admin/platform/success-stories', {
        method: 'POST',
        json: input,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

export function useUpdateSuccessStory(id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateSuccessStoryInput) =>
      adminApiFetch<SuccessStoryDto>(`/admin/platform/success-stories/${id}`, {
        method: 'PATCH',
        json: input,
      }),
    onSuccess: (story) => {
      qc.setQueryData([...KEY, id], story);
      void qc.invalidateQueries({ queryKey: KEY, exact: true });
    },
  });
}

export function useDeleteSuccessStory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<void>(`/admin/platform/success-stories/${id}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
  });
}

/** Enlace temporal (30 min) para ver el caso como el visitante, aunque sea un borrador. */
export function useSuccessStoryPreviewLink() {
  return useMutation({
    mutationFn: (id: string) =>
      adminApiFetch<SuccessStoryPreviewDto>(`/admin/platform/success-stories/${id}/preview`, {
        method: 'POST',
      }),
  });
}

/**
 * Sube una imagen del caso directa al almacenamiento y da su clave y dirección
 * (se guarda con el caso). Las fotos y capturas se reducen en el navegador; el
 * logo no (perdería la transparencia al pasar a JPEG).
 */
export function useUploadSuccessStoryImage(id: string) {
  return useMutation({
    mutationFn: async (args: { file: File; compress?: boolean }) => {
      const file = args.compress === false ? args.file : await compressImage(args.file);
      const up = await adminApiFetch<SuccessStoryImageUploadDto>(
        `/admin/platform/success-stories/${id}/images/upload-url`,
        {
          method: 'POST',
          json: {
            mimeType: file.type,
            sizeBytes: file.size,
            fileName: args.file.name.replace(/\.[^.]+$/, ''),
          },
        },
      );
      const put = await fetch(up.uploadUrl, {
        method: 'PUT',
        headers: up.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      return { key: up.key, url: up.url };
    },
  });
}

/** Tras una acción sobre el caso: deja la ficha nueva y refresca el listado. */
function useStoryUpdated(id: string) {
  const qc = useQueryClient();
  return (story: SuccessStoryDto) => {
    qc.setQueryData([...KEY, id], story);
    void qc.invalidateQueries({ queryKey: KEY, exact: true });
  };
}

/** Centro (tenant) del que salen las cifras calculadas (null = ninguno). */
export function useLinkSuccessStoryTenant(id: string) {
  const onDone = useStoryUpdated(id);
  return useMutation({
    mutationFn: (tenantId: string | null) =>
      adminApiFetch<SuccessStoryDto>(`/admin/platform/success-stories/${id}/tenant`, {
        method: 'PUT',
        json: { tenantId },
      }),
    onSuccess: onDone,
  });
}

/** «Calcular con los datos del centro»: propuestas (no cambia lo publicado). */
export function useCalculateSuccessStoryMetrics(id: string) {
  const onDone = useStoryUpdated(id);
  return useMutation({
    mutationFn: () =>
      adminApiFetch<SuccessStoryDto>(`/admin/platform/success-stories/${id}/metrics/calculate`, {
        method: 'POST',
      }),
    onSuccess: onDone,
  });
}

/** Publica las cifras elegidas del último cálculo. */
export function useApplySuccessStoryMetrics(id: string) {
  const onDone = useStoryUpdated(id);
  return useMutation({
    mutationFn: (placements: ApplySuccessStoryMetricsInput['placements']) =>
      adminApiFetch<SuccessStoryDto>(`/admin/platform/success-stories/${id}/metrics/apply`, {
        method: 'POST',
        json: { placements },
      }),
    onSuccess: onDone,
  });
}

/** «Recalcular»: actualiza las cifras calculadas publicadas con los datos de hoy. */
export function useRecalculateSuccessStoryMetrics(id: string) {
  const onDone = useStoryUpdated(id);
  return useMutation({
    mutationFn: () =>
      adminApiFetch<SuccessStoryDto & { updated: number }>(
        `/admin/platform/success-stories/${id}/metrics/recalculate`,
        { method: 'POST' },
      ),
    onSuccess: onDone,
  });
}

/** Resultados del caso (visitas, clics, formularios y leads). */
export function useSuccessStoryStats(id: string, period: SuccessStoryStatsPeriod) {
  return useQuery({
    queryKey: [...KEY, id, 'stats', period],
    queryFn: () =>
      adminApiFetch<SuccessStoryStatsDto>(
        `/admin/platform/success-stories/${id}/stats?period=${period}`,
      ),
    staleTime: 30_000,
  });
}
