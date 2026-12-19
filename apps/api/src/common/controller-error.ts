/**
 * Lo que cuenta una controladora cuando algo falla puede llevar su dirección en la red del
 * local («dial tcp 192.168.1.50:80: connection refused»). Al negocio se le enseña sin ella;
 * el super admin la ve entera.
 */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi;
const IPV6_RE = /\[[0-9a-f:.]*:[0-9a-f:.]*\](?::\d{1,5})?/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const HOST_RE =
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|home|localdomain)\b(?::\d{1,5})?/gi;

export function sanitizeControllerError(text: string): string;
export function sanitizeControllerError(text: string | null): string | null;
export function sanitizeControllerError(text: string | null): string | null {
  if (!text) return text;
  return text
    .replace(URL_RE, 'la controladora')
    .replace(IPV6_RE, 'la controladora')
    .replace(IPV4_RE, 'la controladora')
    .replace(HOST_RE, 'la controladora');
}
