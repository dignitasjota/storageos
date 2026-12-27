/**
 * Claves de cifrado y de firma de enlaces, leídas de las variables de entorno.
 * Sin ninguna variable nueva todo se hace con `MASTER_ENCRYPTION_KEY`, como
 * siempre.
 */

/** Identificador de `MASTER_ENCRYPTION_KEY` dentro del anillo. */
export const MASTER_KEY_ID = 'master';

const KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;

/** `ENCRYPTION_KEYS`: `id:base64,id2:base64` (32 bytes cada una). */
export function parseEncryptionKeys(value: string | undefined): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  for (const entry of splitList(value)) {
    const separator = entry.indexOf(':');
    const id = entry.slice(0, separator);
    const key = Buffer.from(entry.slice(separator + 1), 'base64');
    if (separator < 1 || !KEY_ID.test(id) || id === MASTER_KEY_ID) {
      throw new Error(
        `ENCRYPTION_KEYS: cada entrada es «id:clave» y el id no puede ser «${MASTER_KEY_ID}»`,
      );
    }
    if (key.length !== 32) throw new Error(`ENCRYPTION_KEYS: la clave «${id}» no tiene 32 bytes`);
    if (keys.has(id)) throw new Error(`ENCRYPTION_KEYS: el id «${id}» está repetido`);
    keys.set(id, key);
  }
  return keys;
}

/** `LINK_SIGNING_KEYS`: una o varias separadas por comas; la primera firma. */
export function parseLinkSigningKeys(value: string | undefined): string[] {
  const keys = splitList(value);
  if (keys.some((k) => k.length < 32)) {
    throw new Error('LINK_SIGNING_KEYS: cada clave debe tener al menos 32 caracteres');
  }
  return keys;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}
