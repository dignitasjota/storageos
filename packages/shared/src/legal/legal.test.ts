import { describe, expect, it } from 'vitest';

import { DEFAULT_LEGAL_DOCUMENTS, LEGAL_SLUGS, legalDocumentDate } from './index';

/** Huella corta del texto (djb2): cambia si cambia una sola letra. */
function fingerprint(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * Huella de cada texto legal de serie junto a su fecha. Si cambias un texto,
 * esta prueba falla: pon en `DEFAULT_LEGAL_DOCUMENTS` la fecha de hoy y copia
 * aquí la huella nueva (la «Última actualización» de la página y el `lastmod`
 * del sitemap salen de esa fecha).
 */
const KNOWN: Record<string, { updatedOn: string; fingerprint: string }> = {
  terms: { updatedOn: '2026-07-18', fingerprint: '1duq9n0' },
  privacy: { updatedOn: '2026-10-15', fingerprint: '1jsad3q' },
  cookies: { updatedOn: '2026-07-02', fingerprint: '13s19e8' },
  'data-deletion': { updatedOn: '2026-10-15', fingerprint: '1y90ifr' },
};

describe('textos legales de serie', () => {
  it.each(LEGAL_SLUGS)('%s: la fecha cambia si cambia el texto', (slug) => {
    const doc = DEFAULT_LEGAL_DOCUMENTS[slug];
    expect({ updatedOn: doc.updatedOn, fingerprint: fingerprint(doc.content) }).toEqual(
      KNOWN[slug],
    );
  });

  it('la fecha del documento: la guardada o la del texto de serie', () => {
    expect(legalDocumentDate({ slug: 'terms', updatedAt: '2026-11-30T10:00:00.000Z' })).toBe(
      '2026-11-30T10:00:00.000Z',
    );
    expect(legalDocumentDate({ slug: 'cookies', updatedAt: null })).toBe('2026-07-02');
  });
});
