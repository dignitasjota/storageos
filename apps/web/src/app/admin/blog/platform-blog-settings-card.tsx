'use client';

import { DEFAULT_PLATFORM_BLOG_SETTINGS, type PlatformBlogSettings } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { PlatformTargetPicker } from './platform-blog-editor-tools';

import { BlogCtaSettingsFields } from '@/components/blog/blog-settings-form';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { usePlatformBlogSettings, useSavePlatformBlogSettings } from '@/lib/admin/hooks';
import { ApiError } from '@/lib/auth/api';

/**
 * Blog de trasteros.pro: la tarjeta que sale al final de todas las entradas
 * (salvo las que ya acaban con una) y la barra fija del móvil. Cambiarlo: rol
 * superadmin.
 */
export function PlatformBlogSettingsCard({ canEdit }: { canEdit: boolean }) {
  const settings = usePlatformBlogSettings();
  const update = useSavePlatformBlogSettings();
  const [form, setForm] = useState<PlatformBlogSettings>(DEFAULT_PLATFORM_BLOG_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (settings.data && !loaded) {
      setForm(settings.data);
      setLoaded(true);
    }
  }, [settings.data, loaded]);

  const end = form.endCta;
  const dirty = !!settings.data && JSON.stringify(form) !== JSON.stringify(settings.data);
  const valid = !end.enabled || (end.title.trim() && end.buttonLabel.trim() && end.href);

  async function save() {
    try {
      const saved = await update.mutateAsync(form);
      setForm(saved);
      toast.success('Ajustes del blog guardados.');
    } catch (err) {
      toast.error(err instanceof ApiError ? err.body.message : 'No se pudo guardar.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Llamada a la acción de las entradas</CardTitle>
      </CardHeader>
      <CardContent>
        {settings.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : !settings.data ? (
          <div className="space-y-2 text-sm">
            <p className="text-muted-foreground">No se han podido cargar los ajustes del blog.</p>
            <Button variant="outline" size="sm" onClick={() => void settings.refetch()}>
              Reintentar
            </Button>
          </div>
        ) : (
          <fieldset disabled={!canEdit} className="space-y-4">
            <BlogCtaSettingsFields
              value={form}
              onChange={setForm}
              renderPicker={(href, onHref) =>
                loaded && (
                  <PlatformTargetPicker currentPostId={undefined} value={href} onChange={onHref} />
                )
              }
              mobileBarLabel="Barra «Probar gratis» y «Pedir demo» fija abajo en el móvil"
              mobileBarHint="Aparece al pasar un tercio de la entrada y se esconde al llegar al final y mientras está el aviso de cookies. Apagada por defecto."
            />
            <div className="flex justify-end">
              <Button onClick={() => void save()} disabled={!dirty || !valid || update.isPending}>
                {update.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                Guardar
              </Button>
            </div>
          </fieldset>
        )}
      </CardContent>
    </Card>
  );
}
