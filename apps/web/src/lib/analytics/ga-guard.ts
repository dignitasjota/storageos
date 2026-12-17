'use client';

import {
  type ConsentCategories,
  consentModeState,
  gaCookieDomains,
  gaCookieNames,
  isAdCookieName,
  measurementNeedsFullLoad,
} from '@storageos/shared';
import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * Google Analytics 4 bajo control. `gtag.js`, una vez cargado, sigue midiendo
 * por su cuenta las páginas que se ven sin recargar (medición mejorada), con
 * la dirección tal cual: la limpieza de `gaInitScript` solo se aplica al
 * cargar. Por eso:
 *
 * - Al salir de la zona medida (se desmonta el componente que lo carga) o al
 *   retirar el permiso, `window['ga-disable-<ID>'] = true` lo para.
 * - Al retirar el permiso se borran además sus cookies (`_ga`, `_ga_<ID>`).
 * - Mientras está cargado, los enlaces internos que salen de una página con
 *   un enlace secreto, que llevan a una o que entran en el área de clientes o
 *   en el panel se abren con carga completa: la página nueva vuelve a pasar
 *   por la limpieza (o no carga GA).
 */

type GaWindow = Window & Record<string, unknown>;

const mounts = new Map<string, number>();

function setGaDisabled(measurementId: string, disabled: boolean): void {
  (window as unknown as GaWindow)[`ga-disable-${measurementId}`] = disabled;
}

/** Borra unas cookies en el host y en sus dominios padre. */
function expireCookies(names: string[]): void {
  if (typeof document === 'undefined') return;
  const expired = 'expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  for (const name of names) {
    document.cookie = `${name}=; ${expired}`;
    for (const domain of gaCookieDomains(window.location.hostname)) {
      document.cookie = `${name}=; ${expired}; domain=.${domain}`;
    }
  }
}

/** Borra las cookies de GA4 de este ID. */
export function clearGaCookies(measurementId: string): void {
  expireCookies(gaCookieNames(measurementId));
}

/** Borra las cookies de publicidad de Google. */
function clearAdCookies(): void {
  if (typeof document === 'undefined') return;
  expireCookies(
    document.cookie
      .split(';')
      .map((c) => (c.split('=')[0] ?? '').trim())
      .filter(isAdCookieName),
  );
}

/** Qué categorías había aceptadas al cargar Google Tag Manager (null = sin cargar). */
let gtmLoaded: ConsentCategories | null = null;

/** Orden de consentimiento en la capa de GTM (necesita el objeto `arguments`). */
function gtmCommand(..._args: unknown[]): void {
  // eslint-disable-next-line prefer-rest-params
  (window as unknown as { dataLayer: unknown[] }).dataLayer.push(arguments);
}

/**
 * Google Tag Manager en marcha (`active`). Un contenedor puede cargar etiquetas
 * que no controlamos y no se puede descargar: si el visitante retira una
 * categoría que tenía aceptada, se recarga la página sin él (y también si añade
 * una, para que arranque con ella).
 */
export function useGtmGuard(active: boolean, consent: ConsentCategories | null): void {
  useLayoutEffect(() => {
    if (!active) return;
    return installFullLoadLinks();
  }, [active]);

  const analytics = consent?.analytics ?? false;
  const ads = consent?.ads ?? false;
  const chosen = consent !== null;
  useEffect(() => {
    if (active) gtmLoaded ??= { analytics, ads };
    if (!gtmLoaded || !chosen) return;
    if (gtmLoaded.analytics !== analytics || gtmLoaded.ads !== ads) window.location.reload();
  }, [active, chosen, analytics, ads]);
}

/**
 * Avisa a Google de la elección del visitante cuando cambia con la etiqueta ya
 * cargada (Consent Mode v2) y, sin publicidad, borra sus cookies.
 */
export function useConsentUpdate(consent: ConsentCategories | null): void {
  const known = consent !== null;
  const analytics = consent?.analytics ?? false;
  const ads = consent?.ads ?? false;
  useEffect(() => {
    // Aún no se ha leído lo que eligió: no se toca nada.
    if (!known) return;
    const w = window as unknown as {
      gtag?: (...args: unknown[]) => void;
      dataLayer?: unknown[];
    };
    const targets = [w.gtag, gtmLoaded ? gtmCommand : undefined];
    for (const send of targets) {
      send?.('consent', 'update', consentModeState({ analytics, ads }));
      send?.('set', 'ads_data_redaction', !ads);
    }
    if (!ads) clearAdCookies();
  }, [known, analytics, ads]);
}

/**
 * Enlaces internos con carga completa cuando la navegación sin recargar
 * dejaría a GA4 ver una dirección con secreto o medir dentro de una zona
 * privada (`measurementNeedsFullLoad`). Se adelanta a `next/link` escuchando
 * en la fase de captura del documento. Devuelve la función que lo quita.
 */
export function installFullLoadLinks(): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    if (link.hasAttribute('data-own-navigation')) return;
    let url: URL;
    try {
      url = new URL(link.href, window.location.href);
    } catch {
      return;
    }
    if (url.origin !== window.location.origin) return;
    // Un ancla en la misma página no navega.
    if (url.pathname === window.location.pathname && url.search === window.location.search) return;
    if (!measurementNeedsFullLoad(window.location.href, url.href)) return;
    e.preventDefault();
    e.stopPropagation();
    window.location.assign(url.href);
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

/**
 * Para usar en el componente que carga GA4: `active` = el script está puesto
 * (hay ID y permiso). Al desmontarse sin que otro lo vuelva a montar en la
 * misma navegación, GA4 queda parado; al pasar de activo a inactivo (retirada
 * del permiso) se borran sus cookies.
 */
export function useGaGuard(measurementId: string | null, active: boolean): void {
  const wasActive = useRef(false);

  useLayoutEffect(() => {
    if (!measurementId || !active) return;
    mounts.set(measurementId, (mounts.get(measurementId) ?? 0) + 1);
    setGaDisabled(measurementId, false);
    const removeLinks = installFullLoadLinks();
    return () => {
      removeLinks();
      mounts.set(measurementId, (mounts.get(measurementId) ?? 1) - 1);
      // Al cambiar de página dentro de la web se desmonta y se vuelve a montar
      // en la misma navegación: solo se para si nadie lo ha vuelto a montar.
      queueMicrotask(() => {
        if ((mounts.get(measurementId) ?? 0) <= 0) setGaDisabled(measurementId, true);
      });
    };
  }, [measurementId, active]);

  useEffect(() => {
    if (!measurementId) return;
    if (active) {
      wasActive.current = true;
    } else if (wasActive.current) {
      // Retiró el permiso estando en la página.
      wasActive.current = false;
      setGaDisabled(measurementId, true);
      clearGaCookies(measurementId);
    }
  }, [measurementId, active]);
}

/**
 * Ir a una zona sin medir (el panel, la activación de la verificación en dos
 * pasos) desde una página pública. Si Google Analytics está cargado (el
 * visitante lo aceptó aquí), con carga completa: sin recargar seguiría
 * midiendo cada pantalla con su dirección (identificadores, nombres, enlaces).
 * Solo rutas propias: `//otro.com` o `/\otro.com` llevan a `fallback`.
 */
export function navigateOutOfMeasurement(
  router: { replace: (href: string) => void },
  target: string,
  fallback = '/dashboard',
): void {
  const url = /^\/(?![/\\])/.test(target) ? target : fallback;
  if (typeof window !== 'undefined' && 'gtag' in window) {
    window.location.replace(url);
    return;
  }
  router.replace(url);
}
