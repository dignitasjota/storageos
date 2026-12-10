'use client';

import {
  PLATFORM_STATIC_PATHS,
  platformBlogPublishCheck,
  type BlogPublishCheckInput,
} from '@storageos/shared';
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { useDeferredValue, useMemo } from 'react';

import { usePlatformBlogLinkTargets } from '@/lib/admin/hooks';
import { ALL_MARKETING_PAGES, marketingPageHref } from '@/lib/marketing/pages';

/**
 * Lo que conviene mirar antes de publicar. Se recalcula mientras se escribe; lo
 * marcado en rojo impide publicar (el servidor también lo comprueba).
 */
export function PlatformBlogPublishCheck({ input }: { input: BlogPublishCheckInput }) {
  const targets = usePlatformBlogLinkTargets();
  const known = useMemo(() => {
    if (!targets.data) return undefined;
    return {
      published: new Set<string>([
        ...PLATFORM_STATIC_PATHS,
        ...ALL_MARKETING_PAGES.map((p) => marketingPageHref(p)),
        ...targets.data.published,
      ]),
      unpublished: new Set(targets.data.unpublished),
    };
  }, [targets.data]);
  // Con el texto diferido, escribir no se frena en entradas largas.
  const deferred = useDeferredValue(JSON.stringify(input));
  const issues = useMemo(
    () => platformBlogPublishCheck(JSON.parse(deferred) as BlogPublishCheckInput, known),
    [deferred, known],
  );
  const blockers = issues.filter((i) => i.level === 'block');
  const warnings = issues.filter((i) => i.level === 'warn');

  return (
    <section className="space-y-2 rounded-lg border p-4" aria-label="Antes de publicar">
      <p className="text-sm font-medium">Antes de publicar</p>
      {issues.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-hidden />
          Todo en orden.
        </p>
      ) : (
        <>
          {blockers.length > 0 && (
            <p className="text-xs text-destructive">
              Con lo marcado en rojo no se puede publicar ni programar. Como borrador sí se guarda.
            </p>
          )}
          <ul className="space-y-1.5 text-sm">
            {blockers.map((i) => (
              <li key={i.code} className="flex items-start gap-2 text-destructive">
                <XCircle className="mt-0.5 size-4 shrink-0" aria-label="Impide publicar" />
                <span className="min-w-0 break-words">{i.message}</span>
              </li>
            ))}
            {warnings.map((i) => (
              <li key={i.code} className="flex items-start gap-2">
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0 text-amber-600"
                  aria-label="Aviso"
                />
                <span className="min-w-0 break-words">{i.message}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {targets.isError && (
        <p className="text-xs text-muted-foreground">
          No se han podido comprobar los enlaces internos.
        </p>
      )}
    </section>
  );
}
