/**
 * Envíos de WhatsApp de los que no se sabe si llegaron. Meta no admite clave de
 * idempotencia: repetirlos a ciegas puede mandar el mensaje dos veces.
 */
export const WHATSAPP_UNCERTAIN_MESSAGE =
  'WhatsApp no ha contestado: puede que el mensaje haya llegado. Compruébalo con el contacto antes de repetirlo.';

/** Fallos anteriores a enviar nada: no se llegó a conectar. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** ¿El error de `fetch` es de antes de enviar la petición? */
export function neverSent(err: unknown): boolean {
  const { cause } = err as { cause?: { code?: string } };
  return NOT_CONNECTED.has(cause?.code ?? '');
}

/** El envío puede haber llegado: no se reintenta solo. */
export class WhatsappUncertainError extends Error {
  constructor() {
    super(WHATSAPP_UNCERTAIN_MESSAGE);
  }
}
