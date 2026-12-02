import { z } from 'zod';

import { tenantEventParams, tenantSizeParams } from './tenant-events';

/**
 * Conversiones medidas en el servidor con el Measurement Protocol de GA4.
 *
 * El navegador solo aporta el identificador de GA4 de quien reserva o se da de
 * alta (`client_id`, de la cookie `_ga`, y el número de sesión, de
 * `_ga_<ID>`), y solo si aceptó la analítica («Aceptar todas»). Cuando se
 * confirma el primer pago de la contratación (o el alta, o la verificación del
 * correo en trasteros.pro), el servidor manda el evento con ese identificador:
 * cuenta aunque el visitante cierre la página, pague por transferencia o
 * confirme el correo en otro navegador. Ningún dato personal ni importe.
 */

/** Endpoint del Measurement Protocol de GA4. */
export const GA4_MP_ENDPOINT = 'https://www.google-analytics.com/mp/collect';

/** `client_id` de GA4: `<aleatorio>.<segundos>` (lo que hay tras `GA1.1.`). */
const CLIENT_ID_RE = /^\d{1,20}\.\d{1,20}$/;
/** Número de sesión de GA4 (segundos de cuando empezó). */
const SESSION_ID_RE = /^\d{1,20}$/;

/** Identificador de GA4 del navegador que se guarda con la reserva o el alta. */
export const Ga4ClientContextSchema = z.object({
  clientId: z.string().regex(CLIENT_ID_RE),
  sessionId: z.string().regex(SESSION_ID_RE).optional(),
});
export type Ga4ClientContext = z.infer<typeof Ga4ClientContextSchema>;

/**
 * Clave secreta de la API de Measurement Protocol (GA4 → Administrador → Flujos
 * de datos → tu web → Secretos de la API de Measurement Protocol). `''` la quita.
 */
export const GA4_API_SECRET_RE = /^[A-Za-z0-9_-]{8,100}$/;
export const Ga4ApiSecretSchema = z
  .string()
  .trim()
  .regex(GA4_API_SECRET_RE, 'Pega solo el valor del secreto (letras, cifras, «-» y «_»)')
  .or(z.literal(''));

/** `GA1.1.123456789.1700000000` → `123456789.1700000000`. */
export function parseGaClientId(cookieValue: string | null | undefined): string | null {
  if (!cookieValue) return null;
  const m = /^GA\d\.\d+\.(\d{1,20}\.\d{1,20})$/.exec(decodeURIComponentSafe(cookieValue.trim()));
  return m?.[1] ?? null;
}

/**
 * Número de sesión de la cookie `_ga_<ID>`, en el formato antiguo
 * (`GS1.1.1700000000.3.1.…`) y en el nuevo (`GS2.1.s1700000000$o3$g1$t…`).
 */
export function parseGaSessionId(cookieValue: string | null | undefined): string | null {
  if (!cookieValue) return null;
  const v = decodeURIComponentSafe(cookieValue.trim());
  const modern = /^GS\d\.\d+\.s(\d{1,20})(?:\$|$)/.exec(v);
  if (modern) return modern[1] ?? null;
  const legacy = /^GS\d\.\d+\.(\d{1,20})(?:\.|$)/.exec(v);
  return legacy?.[1] ?? null;
}

function decodeURIComponentSafe(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

function cookieValue(cookies: string, name: string): string | null {
  for (const part of cookies.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Identificador de GA4 de este navegador a partir de `document.cookie`. Con el
 * ID de medición (`G-ABC123`) lee también la sesión (`_ga_ABC123`). null si no
 * hay cookie de GA4 (GA4 no se cargó: sin permiso, o en el navegador del equipo).
 */
export function readGa4ClientContext(
  cookies: string,
  measurementId?: string | null,
): Ga4ClientContext | null {
  const clientId = parseGaClientId(cookieValue(cookies, '_ga'));
  if (!clientId) return null;
  const streamId = measurementId?.replace(/^G-/i, '').toUpperCase();
  const sessionId =
    streamId && /^[A-Z0-9]+$/.test(streamId)
      ? parseGaSessionId(cookieValue(cookies, `_ga_${streamId}`))
      : null;
  return sessionId ? { clientId, sessionId } : { clientId };
}

/** Cómo se pagó, tal como lo manda el servidor (sin datos de la operación). */
export type ServerPaymentMethod =
  | 'card'
  | 'bizum'
  | 'sepa_debit'
  | 'bank_transfer'
  | 'cash'
  | 'other'
  | 'none';

/** Forma de pago del cobro (`payments.method_type`); sin cobro (0 €), `none`. */
export function serverPaymentMethod(methodType: string | null | undefined): ServerPaymentMethod {
  switch (methodType) {
    case 'card':
    case 'bizum':
    case 'sepa_debit':
    case 'bank_transfer':
    case 'cash':
      return methodType;
    case undefined:
    case null:
      return 'none';
    default:
      return 'other';
  }
}

/** Pasarela del cobro: `stripe`, `gocardless`, `redsys` o `manual` (registrado por el equipo). */
export type ServerPaymentProvider = 'stripe' | 'gocardless' | 'redsys' | 'manual' | 'none';

/** Evento de GA4 tal como va en el cuerpo del Measurement Protocol. */
export interface Ga4MpEvent {
  name: string;
  params: Record<string, string | number>;
}

/**
 * `payment_completed` del primer pago de una contratación: el mismo nombre que
 * manda el navegador en la vuelta del pago, con `transaction_id` (huella de la
 * contratación) para que GA4 no lo cuente dos veces. Sin importe ni datos de la
 * persona; el tamaño pasa por el mismo filtro que en el navegador.
 */
export function ga4PaymentCompletedParams(args: {
  transactionId: string;
  method: ServerPaymentMethod;
  provider: ServerPaymentProvider;
  unitSize?: string | null;
}): Record<string, string> {
  const safe = tenantEventParams({
    payment_method: args.method,
    payment_provider: args.provider,
    ...tenantSizeParams({ name: args.unitSize ?? null }),
  });
  const out: Record<string, string> = { transaction_id: args.transactionId };
  for (const [k, v] of Object.entries(safe)) if (typeof v === 'string') out[k] = v;
  return out;
}

/**
 * Cuerpo del Measurement Protocol: un evento del `client_id` dado, en su sesión
 * si se sabe (así GA4 lo atribuye al origen de esa visita). `engagement_time_msec`
 * hace que cuente como actividad de la sesión.
 */
export function ga4MpBody(args: {
  clientId: string;
  sessionId?: string | null;
  event: Ga4MpEvent;
}): { client_id: string; events: Ga4MpEvent[] } {
  const params: Record<string, string | number> = { ...args.event.params, engagement_time_msec: 1 };
  if (args.sessionId && SESSION_ID_RE.test(args.sessionId)) params.session_id = args.sessionId;
  return { client_id: args.clientId, events: [{ name: args.event.name, params }] };
}

/** Dirección del Measurement Protocol (la clave va en la consulta, como pide Google). */
export function ga4MpUrl(measurementId: string, apiSecret: string): string {
  return `${GA4_MP_ENDPOINT}?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;
}
