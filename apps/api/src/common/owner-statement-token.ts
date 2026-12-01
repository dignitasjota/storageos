import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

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
export function ownerStatementKey(masterKey: string): Buffer {
  return createHash('sha256').update(`owner-statement:v1:${masterKey}`).digest();
}

function sign(key: Buffer, tenantId: string, statementId: string): string {
  return createHmac('sha256', key).update(`${tenantId}:${statementId}`).digest('base64url');
}

export function buildOwnerStatementToken(
  key: Buffer,
  tenantId: string,
  statementId: string,
): string {
  return `${statementId}.${sign(key, tenantId, statementId)}`;
}

/** El id de la liquidación del enlace, sin comprobar aún la firma (falta su tenant). */
export function statementIdFromToken(token: string): string | null {
  const [id, sig, ...rest] = token.split('.');
  if (rest.length > 0 || !id || !sig || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return id;
}

export function verifyOwnerStatementToken(key: Buffer, token: string, tenantId: string): boolean {
  const [id, sig] = token.split('.');
  if (!id || !sig) return false;
  const expected = Buffer.from(sign(key, tenantId, id));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Dirección pública del PDF (en el API, bajo `/v1/public/owner-statements`). */
export function ownerStatementPdfUrl(
  apiBaseUrl: string,
  key: Buffer,
  tenantId: string,
  statementId: string,
): string {
  const token = buildOwnerStatementToken(key, tenantId, statementId);
  return `${apiBaseUrl.replace(/\/+$/, '')}/v1/public/owner-statements/${token}/pdf`;
}
