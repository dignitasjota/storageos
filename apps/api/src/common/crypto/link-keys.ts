import { timingSafeEqual } from 'node:crypto';

import { parseLinkSigningKeys } from './keyring';

/**
 * Claves de los enlaces firmados. Se firma siempre con la primera y se acepta
 * la firma de cualquiera, para poder cambiar de clave sin romper los enlaces
 * ya enviados.
 */
export type LinkSecrets = string | readonly string[];
export type LinkKeys = Buffer | readonly Buffer[];

type Config = { get(key: never, options?: never): unknown };

export function linkSecrets(config: Config): string[] {
  const get = config.get as unknown as (key: string, options: object) => unknown;
  const read = (name: string): string | undefined => {
    const value = get.call(config, name, { infer: true });
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const master = read('MASTER_ENCRYPTION_KEY') ?? '';
  const own = parseLinkSigningKeys(read('LINK_SIGNING_KEYS'));
  if (own.length === 0) return [master];
  return read('LINK_SIGNING_ACCEPT_MASTER') === 'false' ? own : [...own, master];
}

/** Clave derivada para un uso concreto, una por cada secreto. */
export function deriveLinkKeys(secrets: LinkSecrets, derive: (secret: string) => Buffer): LinkKeys {
  return typeof secrets === 'string' ? derive(secrets) : secrets.map(derive);
}

export function signingKey(keys: LinkKeys): Buffer {
  const key = Buffer.isBuffer(keys) ? keys : keys[0];
  if (!key) throw new Error('No hay clave para firmar enlaces');
  return key;
}

/** ¿Alguna de las claves produce esa firma? Comparación en tiempo constante. */
export function signatureMatches(
  keys: LinkKeys,
  given: string,
  sign: (key: Buffer) => string,
): boolean {
  const received = Buffer.from(given);
  return (Buffer.isBuffer(keys) ? [keys] : keys).some((key) => {
    const expected = Buffer.from(sign(key));
    return expected.length === received.length && timingSafeEqual(expected, received);
  });
}
