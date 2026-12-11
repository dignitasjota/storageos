import { isSupportTab } from './impersonation';

/**
 * Preferencias del panel (local elegido, vistas, columnas…). Una pestaña de
 * soporte usa las suyas, que se olvidan al cerrarla: el mismo navegador puede
 * tener abierta la cuenta propia, y compartirlas pisaba su local elegido con
 * uno de otro negocio.
 */
const target = (): Storage => (isSupportTab() ? window.sessionStorage : window.localStorage);

export const panelStorage = {
  getItem(key: string): string | null {
    return typeof window === 'undefined' ? null : target().getItem(key);
  },
  setItem(key: string, value: string): void {
    if (typeof window !== 'undefined') target().setItem(key, value);
  },
  removeItem(key: string): void {
    if (typeof window !== 'undefined') target().removeItem(key);
  },
};
