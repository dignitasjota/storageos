import { createHash, createPublicKey, verify } from 'node:crypto';

/** Margen entre la hora del gateway y la nuestra. */
export const GATEWAY_CLOCK_SKEW_MS = 60_000;

/**
 * Lo que firma el gateway en cada petición con su clave Ed25519. El prefijo evita que
 * una firma hecha para otra cosa valga aquí.
 */
export function gatewaySigningString(args: {
  method: string;
  /** Ruta con sus parámetros, tal como se pide. */
  path: string;
  /** Segundos desde 1970. */
  timestamp: string;
  body: Buffer;
}): string {
  const bodyHash = createHash('sha256').update(args.body).digest('hex');
  return ['TRASTEROS-GW1', args.method, args.path, args.timestamp, bodyHash].join('\n');
}

export function verifyGatewaySignature(args: {
  /** Clave pública de 32 bytes en base64. */
  publicKey: string;
  signature: string;
  signingString: string;
}): boolean {
  try {
    const key = createPublicKey({
      key: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: Buffer.from(args.publicKey, 'base64').toString('base64url'),
      },
      format: 'jwk',
    });
    return verify(
      null,
      Buffer.from(args.signingString),
      key,
      Buffer.from(args.signature, 'base64'),
    );
  } catch {
    return false; // clave o firma con mal formato
  }
}
