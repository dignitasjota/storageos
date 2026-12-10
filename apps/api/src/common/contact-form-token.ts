import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { CONTACT_FORM_MIN_SECONDS, type ContactFormTokenState } from '@storageos/shared';

/**
 * Sello de los formularios de trasteros.pro: la hora en que se cargó, firmada.
 * No se guarda en ningún sitio ni identifica a nadie; sirve para distinguir a
 * quien rellena el formulario de quien llama al API a ciegas.
 *
 * Formato: `<emitido en ms>.<firma base64url>`.
 */
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export function contactFormKey(masterKey: string): Buffer {
  return createHash('sha256').update(`contact-form:v1:${masterKey}`).digest();
}

function sign(key: Buffer, issued: number): string {
  return createHmac('sha256', key).update(String(issued)).digest('base64url');
}

export function buildContactFormToken(key: Buffer, now: number = Date.now()): string {
  return `${now}.${sign(key, now)}`;
}

export function contactFormTokenState(
  key: Buffer,
  token: string | undefined,
  now: number = Date.now(),
): ContactFormTokenState {
  if (!token) return 'missing';
  const [at, sig, ...rest] = token.split('.');
  const issued = Number(at);
  if (rest.length > 0 || !sig || !Number.isSafeInteger(issued)) return 'invalid';
  const expected = Buffer.from(sign(key, issued));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'invalid';
  const age = now - issued;
  if (age > MAX_AGE_MS) return 'invalid';
  return age < CONTACT_FORM_MIN_SECONDS * 1000 ? 'too_fast' : 'ok';
}
