const KEY = 'storageos.portal.paying';
/** Pasado este tiempo, lo apuntado ya no se comprueba. */
const TTL_MS = 30 * 60 * 1000;

/** Apunta qué facturas se van a pagar en el banco, para comprobarlas al volver. */
export function rememberPaying(
  ids: string[],
  /** Lo pendiente antes de pagar, si solo se paga una parte (cuota de un plan). */
  partial: Record<string, number> = {},
): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ids, partial, at: Date.now() }));
  } catch {
    /* sin almacenamiento: no se comprueba */
  }
}

export function takePaying(): { ids: string[]; partial: Record<string, number> } {
  const none = { ids: [], partial: {} };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return none;
    localStorage.removeItem(KEY);
    const data = JSON.parse(raw) as {
      ids?: string[];
      partial?: Record<string, number>;
      at?: number;
    };
    return (data.at ?? 0) > Date.now() - TTL_MS
      ? { ids: data.ids ?? [], partial: data.partial ?? {} }
      : none;
  } catch {
    return none;
  }
}
