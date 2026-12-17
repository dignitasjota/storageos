import {
  type BrowserPurchaseDto,
  cleanPageUrl,
  type Ga4Item,
  gtmEvent,
  tenantContactEvent,
  type TenantEventName,
  type TenantEventPayload,
  tenantEventPayload,
  withEcommerceSetting,
} from '@storageos/shared';

type Gtag = (...args: unknown[]) => void;

/**
 * El Google Analytics de la web del negocio está cargado con el permiso del
 * visitante. Lo marca `GoogleAnalyticsScript`: así un `gtag` que no es del
 * negocio (el de la web de TrasterOS al navegar desde ella) o que siguió
 * cargado tras retirar el permiso no recibe sus eventos.
 */
let tenantAnalyticsOn = false;

/** Por dónde salen los eventos de esta web. */
export interface TenantTracking {
  /** GA4 cargado por la web (`gtag`). */
  direct: boolean;
  /** Google Tag Manager cargado; `ga4MeasurementId` solo si GA4 va por él. */
  gtm: { ga4MeasurementId: string | null } | null;
  /** Tamaños, importes y compra. */
  ecommerce: boolean;
}

const DEFAULT_TRACKING: TenantTracking = { direct: true, gtm: null, ecommerce: true };
let tracking: TenantTracking = DEFAULT_TRACKING;

/**
 * Eventos con `wait` que salieron antes de que el visitante diera permiso
 * (el aviso de cookies sigue abierto): se mandan si acepta estando en la
 * página y se descartan si elige «Solo necesarias».
 */
let pending: (() => void)[] = [];
const MAX_PENDING = 10;

export function setTenantAnalyticsActive(
  on: boolean,
  mode: TenantTracking = DEFAULT_TRACKING,
): void {
  tenantAnalyticsOn = on;
  tracking = mode;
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

/** Evento a la capa de Google Tag Manager. */
function pushToGtm(
  name: TenantEventName,
  payload: TenantEventPayload,
  ga4MeasurementId: string | null,
): void {
  const w = window as unknown as { dataLayer?: unknown[] };
  w.dataLayer = w.dataLayer ?? [];
  w.dataLayer.push({ ecommerce: null });
  w.dataLayer.push(gtmEvent(name, payload, ga4MeasurementId));
}

/** Cuánto se espera a que cargue GA4 en los eventos que salen al abrir la página. */
const WAIT_STEP_MS = 250;
const WAIT_STEPS = 20;

/**
 * Evento de la web del negocio: a GA4 (`gtag`), a Google Tag Manager o a los dos,
 * según cómo mida cada negocio (los componentes no lo saben). No hace nada si el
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
  let pushed = false;
  const send = () => {
    try {
      const gtag = gtagOf();
      if (tenantAnalyticsOn) {
        const out = withEcommerceSetting(name, payload, tracking.ecommerce);
        if (!out) return;
        if (tracking.gtm && !pushed) {
          pushed = true;
          pushToGtm(name, out, tracking.gtm.ga4MeasurementId);
        }
        if (!tracking.direct) return;
        if (gtag) {
          gtag('event', name, out);
          return;
        }
      }
    } catch {
      // La medición nunca puede parar una reserva ni un pago.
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
