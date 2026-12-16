const KEY = 'storageos.portal.paying';
/** Pasado este tiempo, lo apuntado ya no se comprueba. */
const TTL_MS = 30 * 60 * 1000;

/** Apunta qué facturas se van a pagar en el banco, para comprobarlas al volver. */
export function rememberPaying(ids: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ids, at: Date.now() }));
  } catch {
    /* sin almacenamiento: no se comprueba */
  }
}

export function takePaying(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    localStorage.removeItem(KEY);
    const data = JSON.parse(raw) as { ids?: string[]; at?: number };
    return (data.at ?? 0) > Date.now() - TTL_MS ? (data.ids ?? []) : [];
  } catch {
    return [];
  }
}
