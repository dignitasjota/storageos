import { readGa4ClientContext, type Ga4ClientContext } from '@storageos/shared';

import { readConsent } from '@/components/public/cookie-consent';
import { isStaffBrowser, tenantConsentCategories } from '@/lib/tenant-consent';

/**
 * Identificador de Google Analytics de este navegador (cookie `_ga` y su
 * sesión) para que el servidor mande después la conversión (Measurement
 * Protocol): el primer pago de una reserva o el alta en trasteros.pro. Solo
 * con la analítica aceptada y fuera del navegador del equipo; si no, nada.
 */
function contextFromCookies(
  measurementId: string | null | undefined,
): Ga4ClientContext | undefined {
  if (typeof document === 'undefined' || !measurementId) return undefined;
  try {
    return readGa4ClientContext(document.cookie, measurementId) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Web de un negocio (reserva y firma): con su permiso de cookies. */
export function tenantGa4Context(
  tenantSlug: string,
  measurementId: string | null | undefined,
): Ga4ClientContext | undefined {
  if (!tenantConsentCategories(tenantSlug).analytics || isStaffBrowser()) return undefined;
  return contextFromCookies(measurementId);
}

/**
 * GA4 de trasteros.pro tal como lo dejó cargado `PlatformAnalytics`: su ID y
 * si el servidor manda ya `sign_up` y `email_verified` (entonces el navegador
 * no los repite).
 */
interface PlatformGa4State {
  measurementId: string;
  serverEvents: boolean;
}

const STATE_KEY = '__trasterosPlatformGa4';

export function setPlatformGa4State(state: PlatformGa4State | null): void {
  if (typeof window === 'undefined') return;
  (window as unknown as Record<string, PlatformGa4State | null>)[STATE_KEY] = state;
}

export function platformGa4State(): PlatformGa4State | null {
  if (typeof window === 'undefined') return null;
  return (
    (window as unknown as Record<string, PlatformGa4State | null | undefined>)[STATE_KEY] ?? null
  );
}

/** trasteros.pro (alta): con el permiso de cookies de la plataforma. */
export function platformGa4Context(): Ga4ClientContext | undefined {
  const state = platformGa4State();
  if (!state || readConsent() !== 'all' || isStaffBrowser()) return undefined;
  return contextFromCookies(state.measurementId);
}
