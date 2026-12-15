/**
 * ¿Se parecen demasiado dos páginas de zona? Google trata como relleno las
 * páginas casi iguales en las que solo cambia el nombre del lugar. Se compara
 * el texto propio (la presentación) con grupos de tres palabras seguidas y
 * el índice de Jaccard: 1 = idénticas, 0 = nada en común.
 */
const SIMILARITY_THRESHOLD = 0.5;

function shingles(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 3 <= words.length; i += 1) out.add(words.slice(i, i + 3).join(' '));
  return out;
}

export function textSimilarity(a: string, b: string): number {
  const sa = shingles(a);
  const sb = shingles(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const s of sa) if (sb.has(s)) common += 1;
  return common / (sa.size + sb.size - common);
}

export interface SimilarAreaPair {
  a: string;
  b: string;
  similarity: number;
}

/**
 * Parejas de páginas de zona con la presentación demasiado parecida. El nombre
 * del lugar se quita antes de comparar: así «Manises» y «Paterna» no cuentan
 * como diferencia.
 */
export function similarAreaPages(
  pages: { name: string; intro: string | null | undefined }[],
  threshold = SIMILARITY_THRESHOLD,
): SimilarAreaPair[] {
  const clean = pages
    .filter((p) => (p.intro ?? '').trim().length > 0)
    .map((p) => ({
      name: p.name,
      text: (p.intro ?? '').split(p.name).join(' '),
    }));
  const out: SimilarAreaPair[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    for (let j = i + 1; j < clean.length; j += 1) {
      const similarity = textSimilarity(clean[i]!.text, clean[j]!.text);
      if (similarity >= threshold) {
        out.push({ a: clean[i]!.name, b: clean[j]!.name, similarity });
      }
    }
  }
  return out;
}
