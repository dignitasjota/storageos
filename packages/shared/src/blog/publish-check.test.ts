import { describe, expect, it } from 'vitest';

import { platformBlogPublishCheck, platformLinkPath } from './publish-check';

const GOOD = {
  title: 'Cómo montar un negocio de trasteros paso a paso',
  excerpt:
    'Qué necesitas para abrir un negocio de trasteros: local, licencias, inversión y cómo captar a los primeros clientes.',
  contentMarkdown:
    '## El local\n\nTexto con un [enlace](/precios) y una ![foto](https://x.es/a.png).',
  hasCover: true,
  coverImageAlt: 'Pasillo con trasteros',
};

const codes = (
  patch: Partial<typeof GOOD>,
  targets?: Parameters<typeof platformBlogPublishCheck>[1],
) => platformBlogPublishCheck({ ...GOOD, ...patch }, targets).map((i) => `${i.level}:${i.code}`);

describe('comprobación antes de publicar', () => {
  it('una entrada completa no tiene nada que decir', () => {
    expect(codes({})).toEqual([]);
  });

  it('lo que falta pero no rompe la página solo avisa', () => {
    expect(
      codes({ excerpt: '', hasCover: false, contentMarkdown: 'Texto ![](https://x.es/a.png)' }),
    ).toEqual([
      'warn:no_cover',
      'warn:no_excerpt',
      'warn:seo_description_length',
      'warn:image_without_alt',
    ]);
    expect(codes({ coverImageAlt: '' })).toEqual(['warn:no_cover_alt']);
    expect(codes({ contentMarkdown: 'palabra '.repeat(320) })).toEqual(['warn:no_subtitles']);
  });

  it('bloquea huecos, imágenes rotas y bloques mal escritos', () => {
    expect(codes({ contentMarkdown: 'Ahorras [cifra: horas] al mes.' })).toContain(
      'block:placeholder',
    );
    expect(codes({ contentMarkdown: 'Falta [PENDIENTE] esto.' })).toContain('block:placeholder');
    expect(codes({ contentMarkdown: '![Subiendo imagen… 1]()' })).toContain(
      'block:image_uploading',
    );
    expect(codes({ contentMarkdown: '![plano](plano.png)' })).toContain('block:image_broken');
    expect(codes({ contentMarkdown: '[[boton: Sin destino]]' })).toContain('block:broken_block');
  });

  it('no toma por error lo que va en código ni los enlaces', () => {
    expect(codes({ contentMarkdown: '```\n[[boton: x]]\n[cifra]\n```' })).toEqual([]);
    expect(codes({ contentMarkdown: 'Mira [todo](/precios) y `[cifra]`.' })).toEqual([]);
    expect(codes({ contentMarkdown: '[[boton: Probar | /register]]\n\n[[planes]]' })).toEqual([]);
    expect(codes({ contentMarkdown: 'Cita: «trasteros […] seguros».' })).toEqual([
      'warn:maybe_placeholder',
    ]);
  });

  it('avisa de enlaces internos que no llevan a ninguna parte', () => {
    const targets = {
      published: new Set(['/precios', '/blog/otra']),
      unpublished: new Set(['/blog/borrador']),
    };
    const md = [
      '[a](/precios#planes) [b](https://trasteros.pro/blog/otra/) [c](https://otra.es/x)',
      '[d](/no-existe) [e](/blog/borrador)',
      '[[boton: Ir | /tampoco]]',
    ].join('\n\n');
    const issues = platformBlogPublishCheck({ ...GOOD, contentMarkdown: md }, targets);
    expect(issues.map((i) => i.code)).toEqual(['broken_link', 'unpublished_link']);
    expect(issues[0]!.message).toContain('/no-existe');
    expect(issues[0]!.message).toContain('/tampoco');
    expect(issues[0]!.message).not.toContain('otra.es');
    expect(issues[1]!.message).toContain('/blog/borrador');
  });

  it('reconoce los enlaces propios', () => {
    expect(platformLinkPath('https://www.trasteros.pro/precios/?x=1')).toBe('/precios');
    expect(platformLinkPath('https://trasteros.pro')).toBe('/');
    expect(platformLinkPath('//otra.es')).toBeNull();
    expect(platformLinkPath('https://trasteros.pro.otra.es/x')).toBeNull();
  });

  it('un texto enorme y retorcido se comprueba en poco tiempo', () => {
    const nasty = [
      `[[${' '.repeat(20_000)}`,
      '!['.repeat(10_000),
      '[cifra'.repeat(5_000),
      `](${'('.repeat(20_000)}`,
    ].join('\n');
    const start = Date.now();
    platformBlogPublishCheck(
      { ...GOOD, contentMarkdown: nasty },
      {
        published: new Set(),
        unpublished: new Set(),
      },
    );
    expect(Date.now() - start).toBeLessThan(1500);
  });
});
