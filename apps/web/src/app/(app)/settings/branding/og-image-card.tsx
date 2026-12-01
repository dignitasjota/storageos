'use client';

import { TENANT_OG_IMAGE_MAX_BYTES, TENANT_OG_IMAGE_MIME_TYPES } from '@storageos/shared';
import { Loader2, Trash2, Upload } from 'lucide-react';
import { useRef } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { useRemoveTenantOgImage, useUploadTenantOgImage } from '@/lib/branding/hooks';
import { toAcceptedImage } from '@/lib/images/compress';

/**
 * Imagen que enseñan WhatsApp, Facebook, LinkedIn o X al compartir un enlace de
 * la web pública del negocio (SEO web F9). Sin ella, la generada con su nombre,
 * su color y su logo.
 */
export function OgImageCard({ ogImageUrl }: { ogImageUrl: string | null }) {
  const upload = useUploadTenantOgImage();
  const remove = useRemoveTenantOgImage();
  const input = useRef<HTMLInputElement>(null);
  const busy = upload.isPending || remove.isPending;

  async function onFile(picked: File | undefined) {
    if (!picked) return;
    // Se comprime en el navegador (y una HEIC del iPhone pasa a JPG).
    const file = await toAcceptedImage(picked, TENANT_OG_IMAGE_MIME_TYPES);
    if (!(TENANT_OG_IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
      toast.error('Sube una imagen JPG o PNG.');
      return;
    }
    if (file.size > TENANT_OG_IMAGE_MAX_BYTES) {
      toast.error('La imagen no puede pasar de 5 MB.');
      return;
    }
    try {
      await upload.mutateAsync(file);
      toast.success(
        'Imagen actualizada. Las redes guardan la anterior unos días: puede tardar en verse.',
      );
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo subir la imagen.');
    } finally {
      if (input.current) input.current.value = '';
    }
  }

  async function onRemove() {
    try {
      await remove.mutateAsync();
      toast.success('Imagen quitada. Se usa la generada con tu nombre y tu logo.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo quitar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Imagen para redes</CardTitle>
        <CardDescription>
          La que se ve al compartir tu web por WhatsApp, Facebook, LinkedIn o X. JPG o PNG
          horizontal (recomendado 1200 × 630 px), máximo 5 MB; se recorta por los bordes si tiene
          otra proporción. Sin imagen se usa una con tu nombre, tu color y tu logo.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-4">
        <div className="flex aspect-[1200/630] w-48 items-center justify-center overflow-hidden rounded-lg border bg-muted/40">
          {ogImageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={ogImageUrl} alt="Imagen para redes" className="h-full w-full object-cover" />
          ) : (
            <span className="px-2 text-center text-xs text-muted-foreground">
              La generada con tu marca
            </span>
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,.heic,.heif"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <Button type="button" onClick={() => input.current?.click()} disabled={busy}>
          {upload.isPending ? (
            <Loader2 className="mr-2 size-4 animate-spin" />
          ) : (
            <Upload className="mr-2 size-4" />
          )}
          {ogImageUrl ? 'Cambiar imagen' : 'Subir imagen'}
        </Button>
        {ogImageUrl && (
          <Button type="button" variant="outline" onClick={() => void onRemove()} disabled={busy}>
            <Trash2 className="mr-2 size-4" />
            Quitar
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
