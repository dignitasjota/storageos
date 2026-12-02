'use client';

import { DEFAULT_BLOG_SETTINGS, type BlogSettingsDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { TargetPicker } from './blog-insert-dialogs';

import { BlogCtaSettingsFields } from '@/components/blog/blog-settings-form';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/lib/auth/api';
import { useBlogSettings, useUpdateBlogSettings } from '@/lib/blog/hooks';

/**
 * Llamada a la acción que sale al final de todas las entradas (salvo las que
 * ya acaban con una tarjeta) y barra fija del móvil.
 */
export function BlogSettingsCard() {
  const settings = useBlogSettings();
  const update = useUpdateBlogSettings();
  const [form, setForm] = useState<BlogSettingsDto>(DEFAULT_BLOG_SETTINGS);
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
      <CardContent className="space-y-4">
        {settings.isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : (
          <>
            <BlogCtaSettingsFields
              value={form}
              onChange={setForm}
              renderPicker={(href, onHref) =>
                loaded && <TargetPicker currentPostId={undefined} value={href} onChange={onHref} />
              }
              mobileBarLabel="Barra «Reservar» fija abajo en el móvil"
              mobileBarHint="Aparece al pasar un tercio de la entrada (con WhatsApp si lo tienes) y se esconde al llegar al final y mientras está el aviso de cookies."
            />
            <div className="flex justify-end">
              <Button onClick={() => void save()} disabled={!dirty || !valid || update.isPending}>
                {update.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                Guardar
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
