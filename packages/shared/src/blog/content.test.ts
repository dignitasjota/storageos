import { describe, expect, it } from 'vitest';

import {
  blogFaqItems,
  blogImageFileName,
  calloutBlock,
  comparisonBlock,
  faqBlock,
  parseBlogFaq,
  parseWebLink,
  splitBlogContent,
  videoBlock,
} from './content';

describe('parseWebLink', () => {
  it('lee secciones y páginas', () => {
    expect(parseWebLink('web:precios')).toEqual({ kind: 'section', section: 'precios' });
    expect(parseWebLink('web:local/centro-norte')).toEqual({ kind: 'local', slug: 'centro-norte' });
    expect(parseWebLink('web:post/cuantos-metros')).toEqual({
      kind: 'post',
      slug: 'cuantos-metros',
    });
  });
  it('rechaza lo que no es un destino válido', () => {
    expect(parseWebLink('web:otra')).toBeNull();
    expect(parseWebLink('web:local/../admin')).toBeNull();
    expect(parseWebLink('web:local/a/b')).toBeNull();
    expect(parseWebLink('https://x.com')).toBeNull();
  });
});

describe('splitBlogContent', () => {
  it('saca botones y widgets en líneas propias', () => {
    const md = [
      '## ¿Cuántos metros necesitas?',
      'Texto.',
      '[[boton: Consultar trasteros disponibles | web:precios]]',
      '[[calculadora]]',
      '[[Tamaños]]',
      'Final.',
    ].join('\n');
    expect(splitBlogContent(md)).toEqual([
      { type: 'markdown', text: '## ¿Cuántos metros necesitas?\nTexto.' },
      { type: 'button', label: 'Consultar trasteros disponibles', href: 'web:precios' },
      { type: 'widget', widget: 'calculadora' },
      { type: 'widget', widget: 'tamanos' },
      { type: 'markdown', text: 'Final.' },
    ]);
  });
  it('deja como texto lo mal escrito y lo que va en bloques de código', () => {
    const md = [
      '```',
      '[[calculadora]]',
      '```',
      '[[boton: Sin destino]]',
      '[[boton: X | javascript:alert(1)]]',
    ].join('\n');
    const blocks = splitBlogContent(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe('markdown');
  });
});

describe('blogImageFileName', () => {
  it('limpia el nombre del fichero', () => {
    expect(blogImageFileName('Trastero Pequeño Madrid.JPG')).toBe('trastero-pequeno-madrid');
  });
});

describe('comparativa', () => {
  const block = [
    'Intro.',
    '[[comparativa]]',
    'https://x.com/a.jpg | Pequeño | Para cajas',
    ' | Mediano | ',
    '[[/comparativa]]',
    'Final.',
  ].join('\n');
  it('lee una columna por línea', () => {
    expect(splitBlogContent(block)).toEqual([
      { type: 'markdown', text: 'Intro.' },
      {
        type: 'comparison',
        columns: [
          { imageUrl: 'https://x.com/a.jpg', title: 'Pequeño', subtitle: 'Para cajas' },
          { imageUrl: null, title: 'Mediano', subtitle: null },
        ],
      },
      { type: 'markdown', text: 'Final.' },
    ]);
  });
  it('mal escrita se queda como texto', () => {
    const one = '[[comparativa]]\nhttps://x.com/a.jpg | Solo una\n[[/comparativa]]';
    expect(splitBlogContent(one)).toEqual([{ type: 'markdown', text: one }]);
    const five = ['[[comparativa]]', ...Array(5).fill(' | A | '), '[[/comparativa]]'].join('\n');
    expect(splitBlogContent(five)[0]!.type).toBe('markdown');
    const http = '[[comparativa]]\nhttp://x.com/a.jpg | A\n | B\n[[/comparativa]]';
    expect(splitBlogContent(http)[0]!.type).toBe('markdown');
    expect(splitBlogContent('[[comparativa]]\n | A\n | B')[0]!.type).toBe('markdown');
  });
  it('se genera y se vuelve a leer igual', () => {
    const cols = [
      { imageUrl: 'https://x.com/a.jpg', title: 'A | b', subtitle: null },
      { imageUrl: null, title: 'C', subtitle: 'D' },
    ];
    const parsed = splitBlogContent(comparisonBlock(cols));
    expect(parsed[0]).toEqual({
      type: 'comparison',
      columns: [
        { imageUrl: 'https://x.com/a.jpg', title: 'A b', subtitle: null },
        { imageUrl: null, title: 'C', subtitle: 'D' },
      ],
    });
  });
});

describe('vídeo', () => {
  it('lee YouTube y Vimeo y deja como texto lo demás', () => {
    expect(splitBlogContent('[[video: https://youtu.be/abc123]]')).toEqual([
      {
        type: 'video',
        url: 'https://youtu.be/abc123',
        embedUrl: 'https://www.youtube-nocookie.com/embed/abc123',
      },
    ]);
    expect(splitBlogContent('[[vídeo: https://vimeo.com/42]]')[0]).toMatchObject({
      type: 'video',
      embedUrl: 'https://player.vimeo.com/video/42?dnt=1',
    });
    expect(splitBlogContent('[[video: https://evil.com/x]]')[0]!.type).toBe('markdown');
    expect(splitBlogContent('[[video: javascript:alert(1)]]')[0]!.type).toBe('markdown');
    expect(splitBlogContent(videoBlock(' https://youtu.be/abc123 '))[0]!.type).toBe('video');
  });
});

describe('preguntas frecuentes', () => {
  const block = [
    '[[preguntas]]',
    '? ¿Cuánto cuesta?',
    'Desde **40 €**.',
    'Con IVA.',
    '',
    '? ¿Hay fianza?',
    'Sí, un mes.',
    '[[/preguntas]]',
  ].join('\n');
  it('lee cada pregunta con su respuesta', () => {
    expect(splitBlogContent(`Intro.\n${block}`)).toEqual([
      { type: 'markdown', text: 'Intro.' },
      {
        type: 'faq',
        items: [
          { question: '¿Cuánto cuesta?', answer: 'Desde **40 €**.\nCon IVA.' },
          { question: '¿Hay fianza?', answer: 'Sí, un mes.' },
        ],
      },
    ]);
    expect(blogFaqItems(block)).toHaveLength(2);
  });
  it('mal escrita se queda como texto', () => {
    expect(splitBlogContent('[[preguntas]]\n? Sin respuesta\n[[/preguntas]]')[0]!.type).toBe(
      'markdown',
    );
    expect(splitBlogContent('[[preguntas]]\nTexto suelto\n? A\nB\n[[/preguntas]]')[0]!.type).toBe(
      'markdown',
    );
    expect(splitBlogContent('[[preguntas]]\n? A\nB')[0]!.type).toBe('markdown');
    const many = Array.from({ length: 21 }, (_, i) => `? P${i}\nR`).join('\n');
    expect(splitBlogContent(`[[preguntas]]\n${many}\n[[/preguntas]]`)[0]!.type).toBe('markdown');
    expect(parseBlogFaq(['? A', 'B'])).toEqual([{ question: 'A', answer: 'B' }]);
  });
  it('se genera y se vuelve a leer igual (una respuesta con «?» no abre otra pregunta)', () => {
    const items = [
      { question: '¿Cuánto\ncuesta?', answer: 'Poco.\n?Seguro' },
      { question: 'Otra', answer: 'Sí' },
    ];
    expect(splitBlogContent(faqBlock(items))).toEqual([
      {
        type: 'faq',
        items: [
          { question: '¿Cuánto cuesta?', answer: 'Poco.\n¿Seguro' },
          { question: 'Otra', answer: 'Sí' },
        ],
      },
    ]);
  });
  it('un bloque sin cerrar no recorre todo el texto', () => {
    const md = `[[preguntas]]\n${'texto\n'.repeat(5000)}[[/preguntas]]`;
    expect(splitBlogContent(md)[0]!.type).toBe('markdown');
  });
});

describe('recuadro destacado', () => {
  it('lee el tipo y el texto', () => {
    expect(splitBlogContent('[[destacado: Aviso]]\nOjo con **esto**.\n[[/destacado]]')).toEqual([
      { type: 'callout', kind: 'aviso', text: 'Ojo con **esto**.' },
    ]);
    expect(splitBlogContent('[[destacado]]\nX\n[[/destacado]]')[0]).toMatchObject({
      type: 'callout',
      kind: 'consejo',
    });
    expect(splitBlogContent(calloutBlock('oferta', 'Primer mes gratis'))[0]).toEqual({
      type: 'callout',
      kind: 'oferta',
      text: 'Primer mes gratis',
    });
  });
  it('mal escrito se queda como texto', () => {
    expect(splitBlogContent('[[destacado: raro]]\nX\n[[/destacado]]')[0]!.type).toBe('markdown');
    expect(splitBlogContent('[[destacado: aviso]]\n\n[[/destacado]]')[0]!.type).toBe('markdown');
    expect(splitBlogContent('```\n[[destacado: aviso]]\nX\n[[/destacado]]\n```')).toHaveLength(1);
  });
});
