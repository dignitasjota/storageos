/**
 * Antispam de los formularios de trasteros.pro (contacto, demo, calculadora,
 * blog y casos de éxito). Sin servicios externos: se juntan señales y lo que
 * parece spam no se rechaza, se aparta (el panel admin lo enseña y se puede
 * recuperar), así un falso positivo no se pierde.
 */

/**
 * Estado del sello que la web pide al cargar el formulario. `missing` es una
 * web anterior (o un envío directo al API): por sí solo no aparta nada.
 */
export type ContactFormTokenState = 'ok' | 'too_fast' | 'invalid' | 'missing';

/** Menos que esto entre cargar el formulario y enviarlo no lo hace una persona. */
export const CONTACT_FORM_MIN_SECONDS = 3;
/** Envíos de la misma dirección en una hora a partir de los que se apartan. */
export const CONTACT_SPAM_EMAIL_PER_HOUR = 5;
/** Envíos de la misma conexión en un día a partir de los que se apartan. */
export const CONTACT_SPAM_IP_PER_DAY = 20;

export interface ContactSpamSignals {
  name: string;
  message: string;
  company: string;
  token: ContactFormTokenState;
  /** Envíos anteriores con ese email en la última hora. */
  previousFromEmail: number;
  /** Envíos anteriores desde esa conexión en las últimas 24 horas. */
  previousFromIp: number;
}

const LINK_RE = /https?:\/\/|www\./gi;
const MARKUP_LINK_RE = /\[url[=\]]|<a\s+href/i;

function linkCount(text: string): number {
  return text.match(LINK_RE)?.length ?? 0;
}

/** Motivo por el que el envío se aparta como spam, o `null` si pasa. */
export function contactSpamReason(s: ContactSpamSignals): string | null {
  if (linkCount(s.name) > 0 || MARKUP_LINK_RE.test(s.name)) return 'Un enlace en el nombre';
  if (MARKUP_LINK_RE.test(s.message)) return 'Enlaces en formato de foro o HTML';
  const links = linkCount(s.message);
  if (links >= 3) return 'Tres enlaces o más en el mensaje';
  if (s.previousFromEmail >= CONTACT_SPAM_EMAIL_PER_HOUR) {
    return 'Muchos envíos seguidos con el mismo email';
  }
  if (s.previousFromIp >= CONTACT_SPAM_IP_PER_DAY) {
    return 'Muchos envíos desde la misma conexión';
  }
  // Indicios que por separado le pasan a cualquiera: hacen falta dos.
  const hints: string[] = [];
  if (s.token === 'too_fast') hints.push('enviado en menos de 3 segundos');
  if (s.token === 'invalid') hints.push('sello del formulario no válido');
  if (s.token === 'missing') hints.push('enviado sin cargar el formulario');
  if (links > 0) hints.push('lleva enlaces');
  if (linkCount(s.company) > 0) hints.push('un enlace en la empresa');
  if (hints.length < 2) return null;
  const text = hints.join(' y ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
