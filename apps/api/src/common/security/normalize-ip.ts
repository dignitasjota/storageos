import { isIPv4, isIPv6 } from 'node:net';

/**
 * Forma canónica de una IP, para comparar texto con texto: la IPv6 comprimida y
 * en minúsculas, y la «IPv4 dentro de IPv6» (`::ffff:1.2.3.4`) como IPv4. Sin
 * esto, un bloqueo escrito de otra forma no casaba nunca. Lo que no es una IP
 * se devuelve tal cual.
 */
export function normalizeIp(value: string): string {
  const raw = value.trim();
  const withoutZone = raw.split('%')[0] ?? raw;
  if (isIPv4(withoutZone)) return withoutZone;
  if (!isIPv6(withoutZone)) return raw;
  const canonical = new URL(`http://[${withoutZone}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1]!, 16);
  const low = parseInt(mapped[2]!, 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}
