/**
 * Lo que devuelve el modelo, antes de que llegue a un cliente: el razonamiento
 * interno y las marcas para el sistema no se envían nunca, tampoco si la
 * respuesta viene cortada o el modelo las escribe de otra forma.
 */

/** Marca con la que el asistente pide pasar la conversación a una persona. */
export const HANDOFF_MARKER = '[[HUMANO]]';
export const HANDOFF_MARKER_RE = /\[\[\s*HUMANO\s*\]\]/i;
/** Marca con la que el asistente pide crear la reserva (JSON con los datos). */
export const BOOKING_MARKER_RE = /\[\[\s*RESERVA\s*:?\s*(\{[\s\S]*?\})\s*\]\]/i;
/** Marca con la que el modelo indica el idioma del cliente (la quita el servidor). */
export const LANGUAGE_MARKER_RE = /\[\[\s*IDIOMA\s*:?\s*([a-z]{2})(?:[-_][a-z]{2,4})?\s*\]\]/i;
/** Marca con la que el modelo indica qué busca el cliente (la quita el servidor). */
export const INTENT_MARKER_RE = /\[\[\s*INTENCI[OÓó]N\s*:?\s*([a-z_]+)\s*\]\]/i;

const THINK_TAGS = '(?:think|thinking|reasoning)';

/** Quita el razonamiento del modelo, también si la etiqueta se quedó sin cerrar. */
export function stripThinking(text: string): string {
  let out = text.replace(new RegExp(`<(${THINK_TAGS})>[\\s\\S]*?</\\1>`, 'gi'), '');
  // Solo el cierre (la apertura la puso la plantilla del modelo): lo de antes sobra.
  const closing = new RegExp(`</${THINK_TAGS}>`, 'gi');
  let end = -1;
  for (const m of out.matchAll(closing)) end = m.index + m[0].length;
  if (end >= 0) out = out.slice(end);
  // Apertura sin cierre (se acabaron los tokens razonando): todo lo que sigue sobra.
  const open = new RegExp(`<${THINK_TAGS}>`, 'i').exec(out);
  if (open) out = out.slice(0, open.index);
  return out;
}

/** Quita cualquier marca `[[…]]`, reconocida o no, incluida una partida al final. */
export function stripMarkers(text: string): string {
  return text
    .replace(new RegExp(BOOKING_MARKER_RE.source, 'gi'), '')
    .replace(/\[\[[\s\S]*?\]\]/g, '')
    .replace(/\[\[[\s\S]*$/, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
