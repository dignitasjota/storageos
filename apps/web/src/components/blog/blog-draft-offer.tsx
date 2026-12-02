'use client';

import { Button } from '@/components/ui/button';
import { draftTimeLabel, type BlogEditorDraft } from '@/lib/blog/editor-draft';

/** Aviso de los editores del blog: hay una copia sin guardar en este navegador. */
export function BlogDraftOffer({
  draft,
  onRecover,
  onDiscard,
}: {
  draft: BlogEditorDraft;
  onRecover: (draft: BlogEditorDraft) => void;
  onDiscard: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <span>Tienes cambios sin guardar del {draftTimeLabel(draft.savedAt)} en este navegador.</span>
      <span className="flex gap-2">
        <Button type="button" size="sm" onClick={() => onRecover(draft)}>
          Recuperar
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={onDiscard}>
          Descartar
        </Button>
      </span>
    </div>
  );
}
