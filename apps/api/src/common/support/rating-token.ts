import { createHmac } from 'node:crypto';

import {
  deriveLinkKeys,
  signatureMatches,
  signingKey,
  type LinkKeys,
  type LinkSecrets,
} from '../crypto/link-keys';

/** Enlace para valorar un ticket desde el correo, sin iniciar sesión. */
export function supportRatingKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHmac('sha256', Buffer.from(s, 'utf8')).update('support-rating').digest(),
  );
}

function sign(key: Buffer, ticketId: string): string {
  return createHmac('sha256', key).update(ticketId).digest('base64url').slice(0, 32);
}

export function buildRatingToken(keys: LinkKeys, ticketId: string): string {
  return `${ticketId}.${sign(signingKey(keys), ticketId)}`;
}

export function parseRatingToken(keys: LinkKeys, token: string): string | null {
  const [ticketId, signature] = token.split('.');
  if (!ticketId || !signature || !/^[0-9a-f-]{36}$/i.test(ticketId)) return null;
  return signatureMatches(keys, signature, (key) => sign(key, ticketId)) ? ticketId : null;
}
