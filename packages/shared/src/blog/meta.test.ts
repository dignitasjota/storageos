import { describe, expect, it } from 'vitest';

import {
  BLOG_MAX_CATEGORIES,
  blogPostingAuthor,
  demoteBlogH1,
  normalizeBlogCategories,
  parseBlogCategoriesText,
} from './meta';

describe('categorías de una entrada', () => {
  it('quita vacías, espacios sobrantes y repetidas sin distinguir mayúsculas', () => {
    expect(normalizeBlogCategories(['  Precios ', '', 'precios', 'Consejos   útiles'])).toEqual([
      'Precios',
      'Consejos útiles',
    ]);
  });

  it('el campo de texto se separa por comas', () => {
    expect(parseBlogCategoriesText('Precios, Consejos,, ')).toEqual(['Precios', 'Consejos']);
    expect(parseBlogCategoriesText('')).toEqual([]);
  });

  it('el máximo es 3', () => {
    expect(BLOG_MAX_CATEGORIES).toBe(3);
    expect(parseBlogCategoriesText('a,b,c,d')).toHaveLength(4);
  });
});

describe('autor en los datos estructurados', () => {
  it('sin autor no hay campo author', () => {
    expect(blogPostingAuthor(null)).toBeUndefined();
    expect(blogPostingAuthor('   ')).toBeUndefined();
  });

  it('con autor lo expone como Person', () => {
    expect(blogPostingAuthor(' Ana Ruiz ')).toEqual({ '@type': 'Person', name: 'Ana Ruiz' });
  });
});

describe('demoteBlogH1 (B12: un solo H1 por página)', () => {
  it('también con hasta tres espacios delante y un # sin texto', () => {
    expect(demoteBlogH1('  # Título')).toBe('  ## Título');
    expect(demoteBlogH1('#')).toBe('##');
    expect(demoteBlogH1('Título\n  ===')).toBe('## Título');
    // Con cuatro espacios es código, no un título.
    expect(demoteBlogH1('    # código')).toBe('    # código');
  });
  it('pasa el # a ## y deja el resto de niveles', () => {
    expect(demoteBlogH1('# Título\n\n## Sección\n\n### Sub')).toBe(
      '## Título\n\n## Sección\n\n### Sub',
    );
  });

  it('no toca el # dentro de un bloque de código', () => {
    const md = '```md\n# no es un título\n```\n\n# Sí';
    expect(demoteBlogH1(md)).toBe('```md\n# no es un título\n```\n\n## Sí');
  });

  it('no toca las líneas que solo empiezan por # sin espacio', () => {
    expect(demoteBlogH1('#hashtag')).toBe('#hashtag');
  });

  it('convierte el título subrayado con === en H2', () => {
    expect(demoteBlogH1('Mi título\n========\n\nTexto')).toBe('## Mi título\n\nTexto');
  });
});
