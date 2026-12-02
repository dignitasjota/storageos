'use client';

import type { ReactNode } from 'react';

import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** Ajustes de las llamadas a la acción de un blog (el del negocio o el de trasteros.pro). */
export interface BlogCtaSettingsValue {
  endCta: { enabled: boolean; title: string; text: string; buttonLabel: string; href: string };
  mobileBar: boolean;
}

/**
 * Campos de la tarjeta del final de todas las entradas y de la barra fija del
 * móvil. Cada blog pone su selector de destino (`renderPicker`) y el texto de
 * su barra.
 */
export function BlogCtaSettingsFields<T extends BlogCtaSettingsValue>({
  value,
  onChange,
  renderPicker,
  mobileBarLabel,
  mobileBarHint,
}: {
  value: T;
  onChange: (next: T) => void;
  renderPicker: (href: string, onHref: (href: string) => void) => ReactNode;
  mobileBarLabel: string;
  mobileBarHint: string;
}) {
  const end = value.endCta;
  const setEnd = (patch: Partial<T['endCta']>) =>
    onChange({ ...value, endCta: { ...value.endCta, ...patch } });
  return (
    <>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          className="mt-0.5"
          checked={end.enabled}
          onCheckedChange={(v) => setEnd({ enabled: v === true } as Partial<T['endCta']>)}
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
              onChange={(e) => setEnd({ title: e.target.value } as Partial<T['endCta']>)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="blog-end-button">Texto del botón</Label>
            <Input
              id="blog-end-button"
              value={end.buttonLabel}
              maxLength={60}
              onChange={(e) => setEnd({ buttonLabel: e.target.value } as Partial<T['endCta']>)}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="blog-end-text">Frase (opcional)</Label>
            <Input
              id="blog-end-text"
              value={end.text}
              maxLength={300}
              onChange={(e) => setEnd({ text: e.target.value } as Partial<T['endCta']>)}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label>El botón lleva a</Label>
            {renderPicker(end.href, (href) => setEnd({ href } as Partial<T['endCta']>))}
          </div>
        </div>
      )}
      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          className="mt-0.5"
          checked={value.mobileBar}
          onCheckedChange={(v) => onChange({ ...value, mobileBar: v === true })}
        />
        <span>
          {mobileBarLabel}
          <span className="block text-xs text-muted-foreground">{mobileBarHint}</span>
        </span>
      </label>
    </>
  );
}
