import { createHmac, timingSafeEqual } from 'node:crypto';

/** Enlace para valorar un ticket desde el correo, sin iniciar sesión. */
export function supportRatingKey(masterKey: string): Buffer {
  return createHmac('sha256', Buffer.from(masterKey, 'utf8')).update('support-rating').digest();
}

function sign(key: Buffer, ticketId: string): string {
  return createHmac('sha256', key).update(ticketId).digest('base64url').slice(0, 32);
}

export function buildRatingToken(key: Buffer, ticketId: string): string {
  return `${ticketId}.${sign(key, ticketId)}`;
}

export function parseRatingToken(key: Buffer, token: string): string | null {
  const [ticketId, signature] = token.split('.');
  if (!ticketId || !signature || !/^[0-9a-f-]{36}$/i.test(ticketId)) return null;
  const expected = Buffer.from(sign(key, ticketId));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given) ? ticketId : null;
}
