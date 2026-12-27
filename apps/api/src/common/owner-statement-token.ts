import { createHash, createHmac } from 'node:crypto';

import {
  deriveLinkKeys,
  signatureMatches,
  signingKey,
  type LinkKeys,
  type LinkSecrets,
} from './crypto/link-keys';

/**
 * Enlace para descargar el PDF de una liquidación al propietario sin iniciar
 * sesión: va en el correo de la liquidación (el envío de correos no admite
 * adjuntos). Igual que el de las facturas: no se guarda en BD, lleva el id de
 * la liquidación y una firma HMAC con el tenant dentro, y no caduca (es un
 * documento que el propietario guarda).
 *
 * Formato: `<id de la liquidación>.<firma base64url>`.
 */

/** Clave propia derivada de la maestra (no reutiliza la de cifrado tal cual). */
export function ownerStatementKey(secrets: LinkSecrets): LinkKeys {
  return deriveLinkKeys(secrets, (s) =>
    createHash('sha256').update(`owner-statement:v1:${s}`).digest(),
  );
}

function sign(key: Buffer, tenantId: string, statementId: string): string {
  return createHmac('sha256', key).update(`${tenantId}:${statementId}`).digest('base64url');
}

export function buildOwnerStatementToken(
  keys: LinkKeys,
  tenantId: string,
  statementId: string,
): string {
  return `${statementId}.${sign(signingKey(keys), tenantId, statementId)}`;
}

/** El id de la liquidación del enlace, sin comprobar aún la firma (falta su tenant). */
export function statementIdFromToken(token: string): string | null {
  const [id, sig, ...rest] = token.split('.');
  if (rest.length > 0 || !id || !sig || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return id;
}

export function verifyOwnerStatementToken(
  keys: LinkKeys,
  token: string,
  tenantId: string,
): boolean {
  const [id, sig] = token.split('.');
  if (!id || !sig) return false;
  return signatureMatches(keys, sig, (key) => sign(key, tenantId, id));
}

/** Dirección pública del PDF (en el API, bajo `/v1/public/owner-statements`). */
export function ownerStatementPdfUrl(
  apiBaseUrl: string,
  keys: LinkKeys,
  tenantId: string,
  statementId: string,
): string {
  const token = buildOwnerStatementToken(keys, tenantId, statementId);
  return `${apiBaseUrl.replace(/\/+$/, '')}/v1/public/owner-statements/${token}/pdf`;
}
