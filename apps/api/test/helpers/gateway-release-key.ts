import { createPrivateKey, createPublicKey, sign } from 'node:crypto';

/**
 * Clave de firma de versiones del gateway para las pruebas. Fija: `env-setup` pone su
 * parte pública en `GATEWAY_RELEASE_PUBLIC_KEY` antes de arrancar el API.
 */
const SEED = Buffer.alloc(32, 7);
// PKCS#8 de una clave Ed25519: cabecera fija + la semilla de 32 bytes.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateKey = createPrivateKey({
  key: Buffer.concat([PKCS8_PREFIX, SEED]),
  format: 'der',
  type: 'pkcs8',
});

export const RELEASE_PUBLIC_KEY = Buffer.from(
  createPublicKey(privateKey).export({ format: 'jwk' }).x as string,
  'base64url',
).toString('base64');

export const RELEASE_TOKEN = 'token-de-pruebas-para-subir-versiones-del-gateway';

export function signRelease(message: string): string {
  return sign(null, Buffer.from(message), privateKey).toString('base64');
}
