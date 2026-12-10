'use client';

import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';

import type { LegalSlug } from '@storageos/shared';

import { Button } from '@/components/ui/button';
import { useLegalCoherence } from '@/lib/admin/legal-acceptance-hooks';

/**
 * Cosas que están en marcha y que los textos vigentes no nombran. Solo
 * sugiere: el texto lo cambia quien lo edita.
 */
export function LegalCoherenceCard({
  labels,
  onOpen,
}: {
  labels: Record<LegalSlug, string>;
  onOpen: (slug: LegalSlug) => void;
}) {
  const coherence = useLegalCoherence();
  if (coherence.isError) {
    return (
      <p className="text-sm text-muted-foreground">
        No se ha podido comprobar si los textos nombran los servicios en uso.{' '}
        <button type="button" className="underline" onClick={() => void coherence.refetch()}>
          Reintentar
        </button>
      </p>
    );
  }
  const issues = coherence.data ?? [];
  if (issues.length === 0) return null;

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copiado. Pégalo en el texto, revísalo y guarda.');
    } catch {
      toast.error('No se pudo copiar.');
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
      <p className="flex items-center gap-2 font-medium">
        <AlertTriangle className="size-4 shrink-0" />
        Hay servicios en uso que los textos publicados no nombran
      </p>
      <ul className="space-y-3">
        {issues.map((i) => (
          <li key={i.service} className="space-y-1">
            <p>
              <span className="font-medium">{i.label}</span>: no aparece en{' '}
              {i.missingIn.map((slug, k) => (
                <span key={slug}>
                  {k > 0 && ' ni en '}
                  <button type="button" className="underline" onClick={() => onOpen(slug)}>
                    {labels[slug]}
                  </button>
                </span>
              ))}
              .
            </p>
            <p className="text-xs opacity-80">Texto de partida: «{i.suggestion}»</p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => void copy(i.suggestion)}
            >
              Copiar
            </Button>
          </li>
        ))}
      </ul>
      <p className="text-xs opacity-80">
        Es una comprobación por palabras: revisa con tu asesoría cómo tiene que quedar redactado.
      </p>
    </div>
  );
}
