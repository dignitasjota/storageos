import type { BrowserPurchaseDto } from '@storageos/shared';

import { tenantConsentCategories } from '@/lib/tenant-consent';

const KEY = 'storageos.ga4.purchase';
/** Lo que se tarda como mucho en pagar en el banco y volver. */
const TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Guarda la compra antes de ir al banco, para contarla solo si vuelve pagada.
 * Con la analítica aceptada; sin datos personales.
 */
export function rememberPurchase(purchase: BrowserPurchaseDto | null | undefined): void {
  if (typeof window === 'undefined') return;
  try {
    // Un pago nuevo invalida lo que quedara de otro intento.
    window.localStorage.removeItem(KEY);
    if (!purchase || !tenantConsentCategories(purchase.tenantSlug).analytics) return;
    window.localStorage.setItem(KEY, JSON.stringify({ ...purchase, at: Date.now() }));
  } catch {
    /* sin almacenamiento: no se cuenta */
  }
}

/** La compra guardada de ese negocio, una sola vez. */
export function takePurchase(tenantSlug: string): BrowserPurchaseDto['purchase'] | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    window.localStorage.removeItem(KEY);
    const data = JSON.parse(raw) as BrowserPurchaseDto & { at?: number };
    if (data.tenantSlug !== tenantSlug || (data.at ?? 0) < Date.now() - TTL_MS) return null;
    return data.purchase;
  } catch {
    return null;
  }
}
