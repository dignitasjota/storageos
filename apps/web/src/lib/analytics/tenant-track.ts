import {
  type BrowserPurchaseDto,
  cleanPageUrl,
  type Ga4Item,
  tenantContactEvent,
  type TenantEventName,
  type TenantEventPayload,
  tenantEventPayload,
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
 * comprobar nada antes es seguro. Solo salen los parámetros que el catálogo
 * (`TENANT_EVENTS`) permite a cada evento, limpios (sin emails ni teléfonos), y
 * la página va sin enlaces secretos ni datos personales.
 *
 * `wait`: para los eventos que salen al cargar (disponibilidad vista, pago
 * completado), espera unos segundos a que cargue GA4. Si el visitante aún no
 * ha elegido en el aviso de cookies, el evento espera a que acepte (mientras
 * siga en la página); si elige «Solo necesarias», se descarta.
 */
export function trackEvent(
  name: TenantEventName,
  params?: Record<string, string | number | boolean | null | undefined>,
  opts: { wait?: boolean; items?: Ga4Item[] } = {},
): void {
  if (typeof window === 'undefined') return;
  const location = window.location.href;
  const clean = cleanPageUrl(location);
  const payload: TenantEventPayload = {
    ...tenantEventPayload(name, params, opts.items),
    ...(clean !== location ? { page_location: clean } : {}),
  };
  let tries = 0;
  const send = () => {
    const gtag = gtagOf();
    if (gtag) {
      try {
        gtag('event', name, payload);
      } catch {
        // La medición nunca puede parar una reserva ni un pago.
      }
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
 * Clic en un enlace de llamar, de WhatsApp o de cómo llegar: el mismo evento en todas las
 * plantillas, la ficha del local, el blog y la reserva. Lo llama
 * `AttributionRecorder`, que mira los enlaces pulsados en toda la web.
 */
export function trackContactClick(href: string): void {
  const event = tenantContactEvent(href);
  if (event) trackEvent(event.name, event.params);
}

/**
 * Compra confirmada que cuenta el navegador (el negocio no tiene la clave para
 * que la mande el servidor; nunca las dos). GA4 descarta la repetida por su
 * `transaction_id`.
 */
export function trackPurchase(
  purchase: BrowserPurchaseDto['purchase'],
  payment: { method: string; provider: string },
): void {
  const { items, ...params } = purchase;
  trackEvent(
    'purchase',
    {
      ...(params as Record<string, string | number | boolean>),
      payment_method: payment.method,
      payment_provider: payment.provider,
    },
    { wait: true, ...(Array.isArray(items) ? { items } : {}) },
  );
}
