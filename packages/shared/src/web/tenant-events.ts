import { cleanPageUrl } from './platform-events';
import { hostNameOf } from './subdomain';
import { contactKindFromHref } from './web-analytics';

/**
 * Eventos de Google Analytics 4 de la web pública de un negocio (portada,
 * locales, blog, reserva, firma y vuelta del pago). Solo se mandan con el
 * consentimiento del visitante y nunca llevan datos personales: los valores
 * de texto pasan por `safeEventLabel` (fuera emails y números largos, como un
 * teléfono o un documento) y la página va sin enlaces secretos.
 *
 * Nombres que el negocio puede marcar como conversión en GA4:
 * - `phone_click` y `whatsapp_click` (`contact_method`): llamar o escribir.
 * - `size_selected` (`unit_size`, `place`): tamaño elegido en la reserva.
 * - `availability_viewed` (`facility_count`, `size_count`, `sizes_available`):
 *   la reserva enseña los tamaños y precios.
 * - `payment_completed` (`payment_method`, `payment_provider`): primer pago de
 *   una contratación (reserva online, trastero nuevo desde el área de clientes
 *   o contrato enviado a firmar). No cuentan las cuotas ni los cobros del equipo.
 */
export type TenantContactMethod = 'phone' | 'whatsapp';

export type TenantContactEventName = 'phone_click' | 'whatsapp_click';

const CONTACT_EVENT_BY_METHOD: Record<TenantContactMethod, TenantContactEventName> = {
  phone: 'phone_click',
  whatsapp: 'whatsapp_click',
};

/**
 * Evento de GA4 de un enlace de contacto (`tel:` o WhatsApp), o null si el
 * enlace no es de llamar ni de WhatsApp. Es el único sitio que decide el
 * nombre y los parámetros: todas las plantillas y la ficha mandan lo mismo.
 */
export function tenantContactEvent(
  href: string,
): { name: TenantContactEventName; params: { contact_method: TenantContactMethod } } | null {
  const kind = contactKindFromHref(href);
  const method: TenantContactMethod | null =
    kind === 'call_click' ? 'phone' : kind === 'whatsapp_click' ? 'whatsapp' : null;
  if (!method) return null;
  return { name: CONTACT_EVENT_BY_METHOD[method], params: { contact_method: method } };
}

export type TenantPaymentMethod = 'card' | 'bizum' | 'redsys';

/**
 * Forma de pago de la vuelta de Redsys (`?m=`). Sin valor, o con uno que no
 * se conoce, `redsys` (el TPV ofreció las formas de pago que tenga).
 */
export function tenantPaymentMethod(raw: string | null | undefined): TenantPaymentMethod {
  return raw === 'card' || raw === 'bizum' ? raw : 'redsys';
}

/**
 * De qué es el pago que vuelve de Redsys (`?c=`): `booking` = primer pago de
 * una contratación; `invoice` = una cuota u otra factura. Lo decide el API por
 * la factura, no el navegador. Sin valor, o con uno desconocido, `invoice`
 * (no se cuenta como conversión).
 */
export type TenantPaymentContext = 'booking' | 'invoice';

export function tenantPaymentContext(raw: string | null | undefined): TenantPaymentContext {
  return raw === 'booking' ? 'booking' : 'invoice';
}

/** Límite de GA4 para el valor de un parámetro. */
const MAX_LABEL = 100;

/** Cifras de la tirada de números más larga (`600 111 222` → 9; `4.00 - 5.00` → 6). */
function longestDigitRun(v: string): number {
  let best = 0;
  for (const run of v.match(/[\d\s.()+/-]+/g) ?? []) {
    best = Math.max(best, run.match(/\d/g)?.length ?? 0);
  }
  return best;
}

/**
 * Texto que se puede mandar a GA4 (nombre del tamaño, del local…), o
 * undefined. Fuera lo que parezca un dato personal: un email, un número de
 * ocho cifras o más seguidas (teléfono, documento, número de cuenta) o un
 * DNI/NIE. Las medidas («4.00 - 5.00 m²», «10-15-20 m2») sí pasan.
 */
export function safeEventLabel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.replace(/\s+/g, ' ').trim();
  if (!v || v.includes('@') || /%40/i.test(v)) return undefined;
  if (longestDigitRun(v) >= 8) return undefined;
  if (/(?:^|[^a-z0-9])[xyz]?\d{7,8}[\s-]?[a-z](?![a-z0-9])/i.test(v)) return undefined;
  return v.slice(0, MAX_LABEL);
}

export type TenantEventParams = Record<string, string | number | boolean>;

/**
 * Parámetros limpios: los textos por `safeEventLabel`, solo números finitos y
 * claves de identificador (`snake_case`, hasta 40). Lo que no pasa, se quita.
 */
export function tenantEventParams(
  params: Record<string, string | number | boolean | null | undefined> = {},
): TenantEventParams {
  const out: TenantEventParams = {};
  for (const [key, value] of Object.entries(params)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) continue;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string') {
      const label = safeEventLabel(value);
      if (label) out[key] = label;
    }
  }
  return out;
}

/** Parámetros de un tamaño de trastero (`unit_size` con su nombre). */
export function tenantSizeParams(size: { name?: string | null } | null | undefined): {
  unit_size?: string;
} {
  const name = safeEventLabel(size?.name);
  return name ? { unit_size: name } : {};
}

/** Lo que enseña la reserva al cargar: locales, tamaños y cuántos quedan libres. */
export function tenantAvailabilityParams(facilities: { unitTypes: { available: number }[] }[]): {
  facility_count: number;
  size_count: number;
  sizes_available: number;
} {
  const sizes = facilities.flatMap((f) => f.unitTypes);
  return {
    facility_count: facilities.length,
    size_count: sizes.length,
    sizes_available: sizes.filter((s) => s.available > 0).length,
  };
}

// --- Límites de la medición -------------------------------------------------

/**
 * Comienzos de ruta que quedan fuera de la medición de Google Analytics: el
 * área de clientes, el panel y las páginas de seguridad. Llegar a ellas desde
 * una página medida es una carga completa (el `gtag` de la página anterior no
 * debe seguir midiendo dentro).
 */
const UNMEASURED_PREFIXES = ['/portal', '/dashboard', '/admin', '/security'];

function pathOf(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(url);
  const rest = m ? url.slice(m[0].length) : url;
  return (rest.split(/[?#]/)[0] ?? '') || '/';
}

/** ¿La dirección lleva un enlace secreto, datos personales o la vuelta del TPV? */
export function urlHasSecret(url: string): boolean {
  return cleanPageUrl(url) !== url;
}

/**
 * ¿Hay que ir de `from` a `to` recargando la página? Sí si alguna de las dos
 * lleva un secreto (con la navegación sin recargar, Google Analytics mandaría
 * la dirección tal cual, sin pasar por la limpieza) o si `to` está fuera de
 * la zona medida (área de clientes, panel).
 */
export function measurementNeedsFullLoad(from: string, to: string): boolean {
  if (urlHasSecret(from) || urlHasSecret(to)) return true;
  const path = pathOf(to);
  return UNMEASURED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

/**
 * La misma dirección en el otro idioma, para las páginas cuyo idioma va al
 * final de la ruta: reserva (`/book/<slug>[/l/en]`, `/reservar[/<centro>][/l/en]`)
 * y firma (`/sign/<token>[/l/en]`).
 */
export function swapLocaleSuffix(pathname: string, target: 'es' | 'en'): string {
  const base = pathname.replace(/\/+$/, '').replace(/\/l\/(?:es|en)$/, '');
  if (target === 'es') return base || '/';
  return `${base}/l/en`;
}

/** Cookies que deja Google Analytics 4 para un ID de medición (`_ga` y `_ga_<id>`). */
export function gaCookieNames(measurementId: string): string[] {
  const suffix = measurementId.replace(/^G-/i, '');
  return ['_ga', `_ga_${suffix}`];
}

/** Dominios en los que pueden estar esas cookies: el host y cada dominio padre. */
export function gaCookieDomains(hostname: string): string[] {
  const host = hostNameOf(hostname);
  if (!host || /^[\d.]+$/.test(host) || !host.includes('.')) return [];
  const parts = host.split('.');
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) out.push(parts.slice(i).join('.'));
  return out;
}

/**
 * Navegador del equipo: el panel deja esta cookie en el dominio de la
 * plataforma (`.trasteros.pro`) para que también la lean los subdominios de
 * los negocios (`<slug>.trasteros.pro`), que son otro origen.
 */
export const STAFF_NO_TRACK_COOKIE = 'storageos_notrack';

/**
 * Dominio de la cookie del equipo: `.<plataforma>` si el host es la plataforma
 * o un subdominio suyo; null en `localhost`, una IP o un dominio propio.
 */
export function staffCookieDomain(hostname: string, platformHost: string): string | null {
  const host = hostNameOf(hostname);
  const root = hostNameOf(platformHost);
  if (!host || !root || !root.includes('.') || /^[\d.]+$/.test(root)) return null;
  if (host !== root && !host.endsWith(`.${root}`)) return null;
  return `.${root}`;
}
