'use client';

import { toast } from 'sonner';

import { useSuccessStoryPreviewLink } from '@/lib/admin/success-stories-hooks';
import { ApiError } from '@/lib/auth/api';

/** Abre el caso en la web como lo vería el visitante (enlace de 30 minutos, sin publicarlo). */
export function useSuccessStoryPreview() {
  const link = useSuccessStoryPreviewLink();
  async function open(id: string) {
    // La pestaña se abre ya (en el clic) para que el navegador no la bloquee.
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    try {
      const { url } = await link.mutateAsync(id);
      if (tab) tab.location.href = url;
      else window.open(url, '_blank', 'noopener');
    } catch (err) {
      tab?.close();
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo abrir la vista previa.');
    }
  }
  return { open, pending: link.isPending };
}
