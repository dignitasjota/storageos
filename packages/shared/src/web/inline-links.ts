/**
 * Enlaces dentro de un texto corto con la marca `[texto](/ruta)` (SEO web M8:
 * enlaces internos en el texto de las páginas de la web de TrasterOS). Solo se
 * reconocen rutas internas (`/…`, nunca `//…` ni otras webs): cualquier otra
 * cosa se queda como texto.
 */
export type InlineSegment = { text: string; href?: string };

const LINK_RE = /\[([^\]\n]+)\]\((\/(?!\/)[^)\s]*)\)/g;

export function parseInlineLinks(text: string): InlineSegment[] {
  const out: InlineSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const start = m.index ?? 0;
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: m[1]!, href: m[2]! });
    last = start + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** El texto sin las marcas de enlace (para datos estructurados o metadatos). */
export function stripInlineLinks(text: string): string {
  return parseInlineLinks(text)
    .map((s) => s.text)
    .join('');
}

/** Las rutas enlazadas en un texto. */
export function inlineLinkTargets(text: string): string[] {
  return parseInlineLinks(text).flatMap((s) => (s.href ? [s.href] : []));
}
