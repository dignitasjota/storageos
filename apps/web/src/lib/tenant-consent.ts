import {
  PLATFORM_ATTRIBUTION_KEY,
  STAFF_NO_TRACK_COOKIE,
  staffCookieDomain,
  visitOriginAllowed,
} from '@storageos/shared';

import { readConsent } from '@/components/public/cookie-consent';

/**
 * Elección del visitante sobre la medición en la web de un tenant (por negocio,
 * en el navegador). `all` = acepta la analítica (Google Analytics si el negocio
 * lo tiene); `necessary` = solo lo necesario: ni Google Analytics ni la medición
 * propia de visitas. Sin elección (null), la medición propia y anónima funciona
 * y Google Analytics espera a que acepte.
 */
export type TenantConsent = 'all' | 'necessary';

export const TENANT_CONSENT_EVENT = 'storageos:tenant-cookie-consent';

const consentKey = (slug: string) => `storageos.tenant-cookies.${slug}`;

export function readTenantConsent(slug: string): TenantConsent | null {
  if (typeof window === 'undefined') return null;
  try {
    const v = window.localStorage.getItem(consentKey(slug));
    return v === 'all' || v === 'necessary' ? v : null;
  } catch {
    return null;
  }
}

export function writeTenantConsent(slug: string, value: TenantConsent | null): void {
  try {
    if (value) window.localStorage.setItem(consentKey(slug), value);
    else window.localStorage.removeItem(consentKey(slug));
  } catch {
    // Sin almacenamiento (modo privado): se vuelve a preguntar en la próxima visita.
  }
  window.dispatchEvent(new CustomEvent(TENANT_CONSENT_EVENT, { detail: value }));
}

/**
 * Navegador del equipo del negocio: sus visitas no cuentan (ni en la medición
 * propia ni en Google Analytics). Se marca solo al entrar en el panel; la
 * marca queda en este origen y en una cookie del dominio de la plataforma
 * (`.trasteros.pro`), que leen también los subdominios de los negocios. En el
 * dominio propio, se marca abriendo la web una vez con `?no_track=1` (los
 * enlaces «Ver tu web» del panel ya lo llevan; `?no_track=0` lo quita).
 * `off` = el usuario pidió que sí se cuenten (el panel no lo vuelve a marcar).
 */
const NO_TRACK_KEY = 'storageos.notrack';
/** 400 días: lo máximo que guarda un navegador una cookie. */
const NO_TRACK_COOKIE_MAX_AGE = 400 * 86_400;

function platformHost(): string {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) return '';
  try {
    return new URL(site).host;
  } catch {
    return '';
  }
}

function readStaffCookie(): '1' | 'off' | null {
  try {
    const m = new RegExp(`(?:^|;\\s*)${STAFF_NO_TRACK_COOKIE}=([^;]*)`).exec(document.cookie);
    return m?.[1] === '1' ? '1' : m?.[1] === 'off' ? 'off' : null;
  } catch {
    return null;
  }
}

function writeStaffCookie(value: '1' | 'off'): void {
  try {
    const domain = staffCookieDomain(window.location.hostname, platformHost());
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${STAFF_NO_TRACK_COOKIE}=${value}; path=/; max-age=${NO_TRACK_COOKIE_MAX_AGE}; SameSite=Lax${
      domain ? `; domain=${domain}` : ''
    }${secure}`;
  } catch {
    // Sin cookies: queda la marca de este origen.
  }
}

export function isStaffBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const flag = new URLSearchParams(window.location.search).get('no_track');
    if (flag === '1') window.localStorage.setItem(NO_TRACK_KEY, '1');
    else if (flag === '0') window.localStorage.setItem(NO_TRACK_KEY, 'off');
    const local = window.localStorage.getItem(NO_TRACK_KEY);
    if (local === '1') return true;
    if (local === 'off') return false;
  } catch {
    // Sin almacenamiento: se mira la cookie.
  }
  return readStaffCookie() === '1';
}

/** Marca (o desmarca) este navegador como del equipo. `auto` respeta un «sí, cuéntame». */
export function setStaffBrowser(on: boolean, auto = false): void {
  try {
    if (auto && window.localStorage.getItem(NO_TRACK_KEY) === 'off') return;
    window.localStorage.setItem(NO_TRACK_KEY, on ? '1' : 'off');
  } catch {
    // Sin almacenamiento: queda la cookie.
  }
  if (auto && readStaffCookie() === 'off') return;
  writeStaffCookie(on ? '1' : 'off');
}

/** Dirección de la web del negocio con la marca del equipo (`?no_track=1`). */
export function withStaffNoTrack(url: string): string {
  if (!url) return url;
  const [beforeHash, hash] = url.split('#', 2) as [string, string | undefined];
  if (/[?&]no_track=/.test(beforeHash)) return url;
  const sep = beforeHash.includes('?') ? '&' : '?';
  return `${beforeHash}${sep}no_track=1${hash !== undefined ? `#${hash}` : ''}`;
}

/**
 * ¿Se pueden medir sus visitas? No, si eligió «Solo necesarias» o si es el
 * navegador de alguien del equipo.
 */
export function measurementAllowed(slug: string): boolean {
  // La web de TrasterOS (trasteros.pro) usa su propio aviso de cookies.
  if (slug === PLATFORM_ATTRIBUTION_KEY) {
    return visitOriginAllowed(readConsent()) && !isStaffBrowser();
  }
  return readTenantConsent(slug) !== 'necessary' && !isStaffBrowser();
}
