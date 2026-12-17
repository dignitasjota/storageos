import { createHash, randomInt } from 'node:crypto';

/** Sin letras ni cifras que se confundan al leerlas de una etiqueta (0/O, 1/I/L). */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const LENGTH = 12;

/** Código de alta: `ABCD-EFGH-JKMN`, unos 59 bits. */
export function generateEnrolCode(): string {
  const chars = Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]);
  return (chars.join('').match(/.{4}/g) ?? []).join('-');
}

/** Da igual cómo se escriba: minúsculas, espacios o sin guiones. */
export function hashEnrolCode(code: string): string {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return createHash('sha256').update(clean).digest('hex');
}
