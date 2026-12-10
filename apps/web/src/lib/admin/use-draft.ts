'use client';

import { useState } from 'react';

/**
 * Campo de un formulario que se carga del servidor: mientras no se toque, sigue
 * a lo que diga el servidor; lo escrito no se pierde cuando los datos se
 * refrescan. `dirty` = se ha cambiado y aún no se ha guardado.
 */
export function useDraft(server: string | undefined) {
  const [state, setState] = useState<{ base: string | null; value: string }>({
    base: null,
    value: '',
  });
  if (server !== undefined && server !== state.base) {
    const untouched = state.base === null || state.value === state.base;
    setState({ base: server, value: untouched ? server : state.value });
  }
  return {
    value: state.value,
    dirty: state.base !== null && state.value !== state.base,
    set: (value: string) => setState((s) => ({ ...s, value })),
    /** Tras guardar: vuelve a seguir al servidor. */
    reset: () => setState((s) => ({ ...s, value: s.base ?? '' })),
  };
}
