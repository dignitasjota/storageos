'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { UnsavedChangesBar } from '@/components/unsaved-changes-bar';
import { ApiError } from '@/lib/auth/api';
import { runSaveSteps, useUnsavedChangesGuard } from '@/lib/unsaved-changes';

/** Una parte de la página que se guarda con el botón común. */
export interface SaveSection {
  label: string;
  dirty: boolean;
  /** Lanza con un mensaje legible si algo no es válido. */
  save: () => Promise<void>;
  discard: () => void;
}

type Register = (id: string, section: SaveSection | null) => void;

const SaveContext = createContext<Register | null>(null);

/** Apunta una tarjeta al «Guardar» común de la página. */
export function useSaveSection(id: string, section: SaveSection): void {
  const register = useContext(SaveContext);
  useEffect(() => {
    register?.(id, section);
  });
  useEffect(() => () => register?.(id, null), [id, register]);
}

/**
 * Formulario de una tarjeta: se rellena una vez con lo guardado y sabe si hay
 * cambios. `reset` fija lo que acaba de guardar el servidor.
 */
export function useSectionForm<T>(server: T | null) {
  const [state, setState] = useState<{ form: T; saved: T } | null>(null);

  useEffect(() => {
    if (server !== null && !state) setState({ form: server, saved: server });
  }, [server, state]);

  const setForm = useCallback((next: T | ((current: T) => T)) => {
    setState((s) =>
      s ? { ...s, form: typeof next === 'function' ? (next as (c: T) => T)(s.form) : next } : s,
    );
  }, []);
  const reset = useCallback((value: T) => setState({ form: value, saved: value }), []);
  const discard = useCallback(() => setState((s) => (s ? { ...s, form: s.saved } : s)), []);

  return {
    form: state?.form ?? null,
    dirty: !!state && JSON.stringify(state.form) !== JSON.stringify(state.saved),
    setForm,
    reset,
    discard,
  };
}

/** Un solo «Guardar» para toda la página, con aviso al salir sin guardar. */
export function SaveProvider({
  canEdit,
  children,
}: {
  canEdit: boolean;
  children: React.ReactNode;
}) {
  const sections = useRef(new Map<string, SaveSection>());
  const [dirtyIds, setDirtyIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const register = useCallback<Register>((id, section) => {
    if (section) sections.current.set(id, section);
    else sections.current.delete(id);
    setDirtyIds((prev) => {
      const had = prev.includes(id);
      if (!!section?.dirty === had) return prev;
      return had ? prev.filter((x) => x !== id) : [...prev, id];
    });
  }, []);

  const dirty = dirtyIds.length > 0;
  useUnsavedChangesGuard(dirty);

  const changed = () =>
    dirtyIds.map((id) => sections.current.get(id)).filter((s): s is SaveSection => !!s);

  async function saveAll() {
    setSaving(true);
    const failed = await runSaveSteps(
      changed().map((s) => ({ label: s.label, run: s.save })),
      (err) =>
        err instanceof ApiError
          ? err.body.message
          : err instanceof Error
            ? err.message
            : 'No se pudo guardar.',
    );
    setSaving(false);
    if (failed.length === 0) {
      toast.success('Guardado. La web lo enseña en un minuto como mucho.');
      return;
    }
    for (const f of failed) toast.error(`${f.label}: ${f.message}`);
  }

  return (
    <SaveContext.Provider value={register}>
      {children}
      <UnsavedChangesBar
        dirty={dirty}
        saving={saving}
        canSave={canEdit}
        {...(canEdit ? {} : { hint: 'Con el rol de soporte no puedes guardar.' })}
        onSave={() => void saveAll()}
        onDiscard={() => changed().forEach((s) => s.discard())}
      />
    </SaveContext.Provider>
  );
}
