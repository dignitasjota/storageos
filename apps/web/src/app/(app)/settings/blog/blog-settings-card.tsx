'use client';

import { DEFAULT_BLOG_SETTINGS, type BlogSettingsDto } from '@storageos/shared';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { TargetPicker } from './blog-insert-dialogs';

import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
  const setEnd = (patch: Partial<BlogSettingsDto['endCta']>) =>
    setForm((f) => ({ ...f, endCta: { ...f.endCta, ...patch } }));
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
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={end.enabled}
                onCheckedChange={(v) => setEnd({ enabled: v === true })}
              />
              <span>
                Poner una tarjeta al final de todas las entradas
                <span className="block text-xs text-muted-foreground">
                  No se repite en las que ya terminan con una tarjeta propia.
                </span>
              </span>
            </label>
            {end.enabled && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="blog-end-title">Título</Label>
                  <Input
                    id="blog-end-title"
                    value={end.title}
                    maxLength={120}
                    onChange={(e) => setEnd({ title: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="blog-end-button">Texto del botón</Label>
                  <Input
                    id="blog-end-button"
                    value={end.buttonLabel}
                    maxLength={60}
                    onChange={(e) => setEnd({ buttonLabel: e.target.value })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor="blog-end-text">Frase (opcional)</Label>
                  <Input
                    id="blog-end-text"
                    value={end.text}
                    maxLength={300}
                    onChange={(e) => setEnd({ text: e.target.value })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-2">
                  <Label>El botón lleva a</Label>
                  {loaded && (
                    <TargetPicker
                      currentPostId={undefined}
                      value={end.href}
                      onChange={(href) => setEnd({ href })}
                    />
                  )}
                </div>
              </div>
            )}
            <label className="flex items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={form.mobileBar}
                onCheckedChange={(v) => setForm((f) => ({ ...f, mobileBar: v === true }))}
              />
              <span>
                Barra «Reservar» fija abajo en el móvil
                <span className="block text-xs text-muted-foreground">
                  Aparece al pasar un tercio de la entrada (con WhatsApp si lo tienes) y se esconde
                  al llegar al final y mientras está el aviso de cookies.
                </span>
              </span>
            </label>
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
