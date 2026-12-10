import { describe, expect, it } from 'vitest';

import { legalDiff, legalDiffCount } from './diff';

import {
  DEFAULT_LEGAL_DOCUMENTS,
  LEGAL_SLUGS,
  fillLegalPlaceholders,
  legalPlaceholdersIn,
} from '.';

describe('comparar textos legales', () => {
  it('un párrafo retocado cuenta una vez y marca solo la palabra', () => {
    const lines = legalDiff(
      '## Uno\n\nEl plazo es de 30 días.\n\nFin.',
      '## Uno\n\nEl plazo es de 15 días.\n\nFin.',
    );
    expect(legalDiffCount(lines)).toBe(1);
    const edit = lines.find((l) => l.type === 'edit')!;
    expect(edit.before!.filter((p) => p.changed).map((p) => p.text)).toEqual(['30']);
    expect(edit.after!.filter((p) => p.changed).map((p) => p.text)).toEqual(['15']);
  });

  it('añadidos, quitados y sin cambios', () => {
    expect(legalDiff('a\nb', 'a\nb\nc').map((l) => l.type)).toEqual(['same', 'same', 'add']);
    expect(legalDiff('a\nb\nc', 'a\nc').map((l) => l.type)).toEqual(['same', 'del', 'same']);
    expect(legalDiffCount(legalDiff('a\n\nb', 'a\nb'))).toBe(0);
  });
});

describe('textos de serie publicables', () => {
  it('sin notas para el autor ni un delegado de protección de datos inventado', () => {
    for (const slug of LEGAL_SLUGS) {
      expect(DEFAULT_LEGAL_DOCUMENTS[slug].content).not.toMatch(/antes de publicar|DPD/);
    }
  });

  it('las cookies nombran la analítica y la privacidad, Telegram', () => {
    expect(DEFAULT_LEGAL_DOCUMENTS.cookies.content).toContain('Google Analytics');
    expect(DEFAULT_LEGAL_DOCUMENTS.cookies.content).not.toContain('únicamente las cookies');
    expect(DEFAULT_LEGAL_DOCUMENTS.privacy.content).toContain('Telegram');
  });

  it('con los datos fiscales no queda ningún hueco', () => {
    const values = {
      '[NIF]': 'B00000000',
      '[Domicilio social]': 'Calle 1',
      '[localidad]': 'Mislata',
    };
    for (const slug of LEGAL_SLUGS) {
      expect(
        legalPlaceholdersIn(fillLegalPlaceholders(DEFAULT_LEGAL_DOCUMENTS[slug].content, values)),
      ).toEqual([]);
    }
  });
});
