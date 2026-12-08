'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { compressImage } from '../images/compress';

import { adminApiFetch } from './api';

import type {
  CreateSuccessStoryInput,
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
