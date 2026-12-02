import {
  cleanPageUrl,
  tenantContactEvent,
  tenantEventParams,
  type TenantEventParams,
} from '@storageos/shared';

type Gtag = (...args: unknown[]) => void;

/**
 * El Google Analytics de la web del negocio está cargado con el permiso del
 * visitante. Lo marca `GoogleAnalyticsScript`: así un `gtag` que no es del
 * negocio (el de la web de TrasterOS al navegar desde ella) o que siguió
 * cargado tras retirar el permiso no recibe sus eventos.
 */
let tenantAnalyticsOn = false;

/**
 * Eventos con `wait` que salieron antes de que el visitante diera permiso
 * (el aviso de cookies sigue abierto): se mandan si acepta estando en la
 * página y se descartan si elige «Solo necesarias».
 */
let pending: (() => void)[] = [];
const MAX_PENDING = 10;

export function setTenantAnalyticsActive(on: boolean): void {
  tenantAnalyticsOn = on;
  if (on && pending.length > 0) {
    const queued = pending;
    pending = [];
    for (const send of queued) send();
  }
}

/** Eligió «Solo necesarias»: lo que esperaba su permiso no se manda. */
export function discardPendingTenantEvents(): void {
  pending = [];
}

function gtagOf(): Gtag | undefined {
  if (typeof window === 'undefined' || !tenantAnalyticsOn) return undefined;
  return (window as unknown as { gtag?: Gtag }).gtag;
}

/** Cuánto se espera a que cargue GA4 en los eventos que salen al abrir la página. */
const WAIT_STEP_MS = 250;
const WAIT_STEPS = 20;

/**
 * Evento de GA4 de la web del negocio (`gtag('event', …)`). No hace nada si el
 * negocio no tiene GA4 o el visitante no aceptó la analítica: llamarlo sin
 * comprobar nada antes es seguro. Los parámetros se limpian (sin emails ni
 * teléfonos) y la página va sin enlaces secretos ni datos personales.
 *
 * `wait`: para los eventos que salen al cargar (disponibilidad vista, pago
 * completado), espera unos segundos a que cargue GA4. Si el visitante aún no
 * ha elegido en el aviso de cookies, el evento espera a que acepte (mientras
 * siga en la página); si elige «Solo necesarias», se descarta.
 */
export function trackEvent(
  name: string,
  params?: Record<string, string | number | boolean | null | undefined>,
  opts: { wait?: boolean } = {},
): void {
  if (typeof window === 'undefined') return;
  const location = window.location.href;
  const clean = cleanPageUrl(location);
  const payload: TenantEventParams = {
    ...tenantEventParams(params),
    ...(clean !== location ? { page_location: clean } : {}),
  };
  let tries = 0;
  const send = () => {
    const gtag = gtagOf();
    if (gtag) {
      gtag('event', name, payload);
      return;
    }
    if (!opts.wait) return;
    if (!tenantAnalyticsOn) {
      // Sin permiso todavía: espera a que lo dé (o se descarta).
      if (pending.length < MAX_PENDING) {
        tries = 0;
        pending.push(send);
      }
      return;
    }
    // Con permiso, a que termine de cargar `gtag.js`.
    if (++tries > WAIT_STEPS) return;
    window.setTimeout(send, WAIT_STEP_MS);
  };
  send();
}

/**
 * Clic en un enlace de llamar o de WhatsApp: el mismo evento en todas las
 * plantillas, la ficha del local, el blog y la reserva. Lo llama
 * `AttributionRecorder`, que mira los enlaces pulsados en toda la web.
 */
export function trackContactClick(href: string): void {
  const event = tenantContactEvent(href);
  if (event) trackEvent(event.name, event.params);
}
