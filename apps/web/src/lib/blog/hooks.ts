'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  BlogCoverUploadResponseDto,
  BlogImageDto,
  BlogPostDraftDto,
  BlogPostDto,
  BlogSettingsDto,
  BlogStatsDto,
  CreateBlogPostInput,
  DraftBlogPostInput,
  UpdateBlogPostInput,
} from '@storageos/shared';

import { apiFetch } from '@/lib/auth/api';
import { compressImage } from '@/lib/images/compress';

const blogKey = ['blog-posts'] as const;
const blogDetailKey = (id: string) => ['blog-posts', id] as const;

export function useBlogPosts() {
  return useQuery({
    queryKey: blogKey,
    queryFn: () => apiFetch<BlogPostDto[]>('/blog-posts'),
  });
}

export function useBlogPost(id: string | null) {
  return useQuery({
    queryKey: blogDetailKey(id ?? ''),
    queryFn: () => apiFetch<BlogPostDto>(`/blog-posts/${id}`),
    enabled: id != null,
  });
}

export function useCreateBlogPost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateBlogPostInput) =>
      apiFetch<BlogPostDto>('/blog-posts', { method: 'POST', json: input }),
    onSuccess: () => qc.invalidateQueries({ queryKey: blogKey }),
  });
}

export function useUpdateBlogPost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; input: UpdateBlogPostInput }) =>
      apiFetch<BlogPostDto>(`/blog-posts/${args.id}`, { method: 'PATCH', json: args.input }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: blogKey });
      void qc.invalidateQueries({ queryKey: blogDetailKey(data.id) });
    },
  });
}

export function useDeleteBlogPost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/blog-posts/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: blogKey }),
  });
}

/** Borrador con IA de una entrada (no guarda nada; gasta una consulta). */
export function useDraftBlogPost() {
  return useMutation({
    mutationFn: (input: DraftBlogPostInput) =>
      apiFetch<BlogPostDraftDto>('/blog-posts/draft', { method: 'POST', json: input }),
  });
}

export function useSetBlogPostCover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; coverImageKey: string | null }) =>
      apiFetch<BlogPostDto>(`/blog-posts/${args.id}/cover`, {
        method: 'PUT',
        json: { coverImageKey: args.coverImageKey },
      }),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: blogKey });
      void qc.invalidateQueries({ queryKey: blogDetailKey(data.id) });
    },
  });
}

/** Sube la portada de un post a MinIO vía URL firmada y confirma la key. */
/** Sube la portada (con el nombre de fichero que verá Google) y la confirma. */
export function useUploadBlogCover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      file,
      fileName,
    }: {
      id: string;
      file: File;
      fileName?: string;
    }): Promise<BlogPostDto> => {
      const presign = await apiFetch<BlogCoverUploadResponseDto>(
        `/blog-posts/${id}/cover/upload-url`,
        {
          method: 'POST',
          json: {
            mimeType: file.type,
            sizeBytes: file.size,
            ...(fileName ? { fileName } : {}),
          },
        },
      );
      const put = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: presign.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      return apiFetch<BlogPostDto>(`/blog-posts/${id}/cover`, {
        method: 'PUT',
        json: { coverImageKey: presign.key },
      });
    },
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: blogKey });
      void qc.invalidateQueries({ queryKey: blogDetailKey(data.id) });
    },
  });
}

/**
 * Sube una imagen para el texto de un post (comparativas) y devuelve su
 * dirección pública. No necesita que el post esté guardado.
 */
export function useUploadBlogImage() {
  return useMutation({
    mutationFn: async (input: File): Promise<string> => {
      const file = await compressImage(input);
      const presign = await apiFetch<BlogCoverUploadResponseDto>('/blog-posts/images/upload-url', {
        method: 'POST',
        json: { mimeType: file.type, sizeBytes: file.size, fileName: input.name },
      });
      const put = await fetch(presign.uploadUrl, {
        method: 'PUT',
        headers: presign.requiredHeaders,
        body: file,
      });
      if (!put.ok) throw new Error('No se pudo subir la imagen');
      const res = await apiFetch<BlogImageDto>('/blog-posts/images/confirm', {
        method: 'POST',
        json: { key: presign.key },
      });
      return res.url;
    },
  });
}

const settingsKey = ['blog-posts', 'settings'] as const;

/** Llamada a la acción del final de las entradas y barra del móvil. */
export function useBlogSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: () => apiFetch<BlogSettingsDto>('/blog-posts/settings'),
  });
}

export function useUpdateBlogSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: BlogSettingsDto) =>
      apiFetch<BlogSettingsDto>('/blog-posts/settings', { method: 'PUT', json: input }),
    onSuccess: (data) => qc.setQueryData(settingsKey, data),
  });
}

/** Visitas, clics, contactos y reservas de cada entrada (30 o 90 días). */
export function useBlogStats(days: 30 | 90) {
  return useQuery({
    queryKey: ['blog-posts', 'stats', days] as const,
    queryFn: () => apiFetch<BlogStatsDto>(`/blog-posts/stats?days=${days}`),
  });
}
