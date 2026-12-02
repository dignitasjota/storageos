import { describe, expect, it } from 'vitest';

import { latestDate, renderSitemap, withLanguageUrls } from './sitemap-xml';

describe('sitemap.xml', () => {
  it('pone los enlaces de idioma después de lastmod, changefreq y priority', () => {
    const xml = renderSitemap([
      {
        loc: 'https://x.es/',
        lastmod: '2026-10-20T10:00:00.000Z',
        changefreq: 'daily',
        priority: 1,
        alternates: { es: 'https://x.es/', en: 'https://x.es/l/en' },
      },
    ]);
    const url = xml.split('\n').find((l) => l.startsWith('<url>'))!;
    expect(url.indexOf('<lastmod>2026-10-20</lastmod>')).toBeGreaterThan(url.indexOf('<loc>'));
    expect(url.indexOf('<priority>1.0</priority>')).toBeLessThan(url.indexOf('<xhtml:link'));
    expect(url).toContain('hreflang="x-default" href="https://x.es/"');
    expect(xml).toContain('xmlns:xhtml=');
  });

  it('escapa las URLs y no declara xhtml si no hay idiomas', () => {
    const xml = renderSitemap([{ loc: 'https://x.es/a?b=1&c=2' }]);
    expect(xml).toContain('<loc>https://x.es/a?b=1&amp;c=2</loc>');
    expect(xml).not.toContain('xmlns:xhtml');
  });
});

describe('latestDate', () => {
  it('devuelve la más reciente e ignora vacías o inválidas', () => {
    expect(latestDate(['2026-01-02T00:00:00.000Z', null, 'x', '2026-03-01'])).toBe(
      '2026-03-01T00:00:00.000Z',
    );
    expect(latestDate([undefined, ''])).toBeUndefined();
  });
});

describe('withLanguageUrls', () => {
  it('añade una entrada propia por cada versión en otro idioma, con los mismos hreflang', () => {
    const urls = withLanguageUrls([
      {
        loc: 'https://x.es/precios',
        lastmod: '2026-11-01',
        priority: 0.8,
        alternates: { es: 'https://x.es/precios', en: 'https://x.es/l/en/precios' },
      },
      { loc: 'https://x.es/blog/a', lastmod: '2026-11-02' },
    ]);
    expect(urls.map((u) => u.loc)).toEqual([
      'https://x.es/precios',
      'https://x.es/l/en/precios',
      'https://x.es/blog/a',
    ]);
    expect(urls[1]).toMatchObject({
      lastmod: '2026-11-01',
      priority: 0.8,
      alternates: { es: 'https://x.es/precios', en: 'https://x.es/l/en/precios' },
    });
  });
});
