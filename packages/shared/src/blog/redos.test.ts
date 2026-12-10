import { describe, expect, it } from 'vitest';

import { splitBlogContent } from './content';
import { blogHeadings, blogPlainText, blogReadingMinutes } from './toc';

/**
 * Una entrada la analiza el API en cada lectura (también las de los negocios):
 * ninguna línea puede tardar más que un instante.
 */
const SPACES = ' '.repeat(20_000);
const HOSTILE = [
  `[[a:${SPACES}x`,
  `[[a${SPACES}:${SPACES}]x`,
  `[[boton:${SPACES}x]`,
  `## a${SPACES}x`,
  `## a${' #'.repeat(10_000)}x`,
  `${SPACES}x`,
  `[[preguntas]]\n?${SPACES}\u2028x\n[[/preguntas]]`,
  '['.repeat(40_000),
  '!['.repeat(20_000),
  '[a]('.repeat(10_000),
  '<'.repeat(40_000),
];

describe('blog: líneas hostiles', () => {
  it.each(HOSTILE.map((line, i) => [i, line]))('la línea %i se analiza al momento', (_i, line) => {
    const start = Date.now();
    splitBlogContent(line);
    splitBlogContent(line, { site: 'platform' });
    blogHeadings(line);
    blogReadingMinutes(line);
    expect(Date.now() - start).toBeLessThan(1_500);
  });

  it('sigue reconociendo bloques y subtítulos como antes', () => {
    expect(splitBlogContent('[[ boton :  Reservar | web:precios  ]]')).toEqual([
      { type: 'button', label: 'Reservar', href: 'web:precios' },
    ]);
    expect(splitBlogContent('[[calculadora]]')[0]?.type).toBe('widget');
    expect(splitBlogContent('[[calculadora sobra]]')[0]?.type).toBe('markdown');
    expect(blogHeadings('## Precios ##\n### C#  \n#### no').map((h) => [h.level, h.text])).toEqual([
      [2, 'Precios'],
      [3, 'C'],
    ]);
    expect(blogPlainText('Ver [la guía](/blog/a) y ![foto](https://x/y.png)')).toBe(
      'Ver la guía y foto',
    );
  });
});
