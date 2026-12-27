import { createHash, createHmac } from 'node:crypto';

import { CONTACT_FORM_MIN_SECONDS, type ContactFormTokenState } from '@storageos/shared';

import {
  deriveLinkKeys,
  signatureMatches,
  signingKey,
  type LinkKeys,
  type LinkSecrets,
} from './crypto/link-keys';

/**
 * Sello de los formularios de trasteros.pro: la hora en que se cargó, firmada.
 * No se guarda en ningún sitio ni identifica a nadie; sirve para distinguir a
 * quien rellena el formulario de quien llama al API a ciegas.
 *
 * Formato: `<emitido en ms>.<firma base64url>`.
 */
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export function contactFormKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHash('sha256').update(`contact-form:v1:${s}`).digest(),
  );
}

function sign(key: Buffer, issued: number): string {
  return createHmac('sha256', key).update(String(issued)).digest('base64url');
}

export function buildContactFormToken(keys: LinkKeys, now: number = Date.now()): string {
  return `${now}.${sign(signingKey(keys), now)}`;
}

export function contactFormTokenState(
  keys: LinkKeys,
  token: string | undefined,
  now: number = Date.now(),
): ContactFormTokenState {
  if (!token) return 'missing';
  const [at, sig, ...rest] = token.split('.');
  const issued = Number(at);
  if (rest.length > 0 || !sig || !Number.isSafeInteger(issued)) return 'invalid';
  if (!signatureMatches(keys, sig, (key) => sign(key, issued))) return 'invalid';
  const age = now - issued;
  if (age > MAX_AGE_MS) return 'invalid';
  return age < CONTACT_FORM_MIN_SECONDS * 1000 ? 'too_fast' : 'ok';
}
