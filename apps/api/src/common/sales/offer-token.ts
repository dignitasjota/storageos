import { createHash, createHmac } from 'node:crypto';

import {
  deriveLinkKeys,
  signatureMatches,
  signingKey,
  type LinkKeys,
  type LinkSecrets,
} from '../crypto/link-keys';

/**
 * Firma del enlace de una propuesta en su correo. Al abrirlo se anota cuándo la
 * vio y se le lleva a aceptarla; la firma impide marcar como abierta la de otro.
 */
export function offerKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHash('sha256').update(`quote-offer-open:v1:${s}`).digest(),
  );
}

const sign = (key: Buffer, offerId: string): string =>
  createHmac('sha256', key).update(offerId).digest('base64url').slice(0, 22);

export function signOffer(keys: LinkKeys, offerId: string): string {
  return sign(signingKey(keys), offerId);
}

export function verifyOffer(keys: LinkKeys, offerId: string, sig: string | undefined): boolean {
  if (!sig) return false;
  return signatureMatches(keys, sig, (key) => sign(key, offerId));
}
