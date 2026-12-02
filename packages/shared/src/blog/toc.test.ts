import { describe, expect, it } from 'vitest';

import {
  blogHeadingSlug,
  blogHeadings,
  blogHeadingsByBlock,
  blogPlainText,
  blogReadableText,
  blogReadingMinutes,
  blogTableOfContents,
  createBlogHeadingIds,
} from './toc';

describe('blogHeadingSlug', () => {
  it('quita acentos y signos', () => {
    expect(blogHeadingSlug('¿Cuántos metros necesitas?')).toBe('cuantos-metros-necesitas');
    expect(blogHeadingSlug('¿?')).toBe('seccion');
  });
});

describe('createBlogHeadingIds', () => {
  it('añade un sufijo a los repetidos sin chocar con uno escrito a mano', () => {
    const assign = createBlogHeadingIds();
    expect(assign('precios')).toBe('precios');
    expect(assign('precios-2')).toBe('precios-2');
    expect(assign('precios')).toBe('precios-3');
    expect(assign('precios')).toBe('precios-4');
  });
});

describe('blogHeadings', () => {
  it('lee ## y ### (también subrayados), sin los de bloques de código', () => {
    const md = [
      '## Uno **fuerte**',
      'texto',
      '### Sub [enlace](web:precios)',
      '```',
      '## No es título',
      '```',
      'Dos',
      '---',
      '#### Nivel 4 no cuenta',
      '> ## Dentro de una cita no cuenta',
    ].join('\n');
    expect(blogHeadings(md).map((h) => [h.level, h.text, h.id])).toEqual([
      [2, 'Uno fuerte', 'uno-fuerte'],
      [3, 'Sub enlace', 'sub-enlace'],
      [2, 'Dos', 'dos'],
    ]);
  });
  it('comparte los id entre los trozos de una entrada', () => {
    const md = '## Precios\n[[calculadora]]\n# Precios';
    expect(blogHeadingsByBlock(md).map((b) => b.map((h) => h.id))).toEqual([
      ['precios'],
      [],
      ['precios-2'],
    ]);
  });
});

describe('blogTableOfContents', () => {
  it('solo con 3 subtítulos de nivel 2 o más', () => {
    expect(blogTableOfContents('## A\n## B\n### b1')).toEqual([]);
    expect(blogTableOfContents('## A\n## B\n### b1\n# C').map((h) => h.id)).toEqual([
      'a',
      'b',
      'b1',
      'c',
    ]);
  });
});

describe('tiempo de lectura', () => {
  it('no cuenta la sintaxis de los bloques', () => {
    const md = [
      '## Título',
      'Hola **mundo** [aquí](https://x.com).',
      '[[calculadora]]',
      '[[video: https://youtu.be/abc]]',
      '[[destacado: aviso]]',
      'Cuidado',
      '[[/destacado]]',
      '[[preguntas]]',
      '? Pregunta',
      'Respuesta',
      '[[/preguntas]]',
    ].join('\n');
    expect(blogReadableText(md).split(/\s+/).filter(Boolean)).toEqual([
      'Título',
      'Hola',
      'mundo',
      'aquí.',
      'Cuidado',
      'Pregunta',
      'Respuesta',
    ]);
    expect(blogReadingMinutes(md)).toBe(1);
    expect(blogReadingMinutes('palabra '.repeat(1000))).toBe(5);
    expect(blogPlainText('*a* y _b_ `c`')).toBe('a y b c');
  });
});
