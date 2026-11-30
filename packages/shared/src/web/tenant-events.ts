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
 * - `payment_completed` (`payment_method`, `payment_provider`): pago hecho.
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

/** Límite de GA4 para el valor de un parámetro. */
const MAX_LABEL = 100;

/**
 * Texto que se puede mandar a GA4 (nombre del tamaño, del local…), o
 * undefined. Fuera lo que parezca un dato personal: un email o un número de
 * seis cifras o más seguidas (teléfono, documento, número de cuenta).
 */
export function safeEventLabel(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.replace(/\s+/g, ' ').trim();
  if (!v || v.includes('@') || /%40/i.test(v)) return undefined;
  if (/\d[\d\s.-]{4,}\d/.test(v) && (v.match(/\d/g)?.length ?? 0) >= 6) return undefined;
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
