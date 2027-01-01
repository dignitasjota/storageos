// La reserva recién hecha en esta pestaña: si el visitante vuelve atrás o
// recarga, se le ofrece seguir con ella en vez de crear otra.
const KEY = 'storageos.booking.';
const TTL_MS = 72 * 3600 * 1000;

export function rememberBooking(slug: string, href: string): void {
  try {
    sessionStorage.setItem(KEY + slug, JSON.stringify({ href, at: Date.now() }));
  } catch {
    // Sin almacenamiento no se ofrece retomarla.
  }
}

export function pendingBooking(slug: string): string | null {
  try {
    const r = JSON.parse(sessionStorage.getItem(KEY + slug) ?? 'null') as {
      href?: string;
      at?: number;
    } | null;
    return r?.href?.startsWith('/sign/') && (r.at ?? 0) > Date.now() - TTL_MS ? r.href : null;
  } catch {
    return null;
  }
}
