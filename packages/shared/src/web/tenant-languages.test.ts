import { describe, expect, it } from 'vitest';

import {
  areaPageHasOwnText,
  ENGLISH_HOME_TITLE_MAX,
  englishHomeTitle,
  tenantLanguageLinks,
  tenantPageTranslated,
} from './tenant-languages';

const noText = { intro: null, nearestNote: null, faqs: [] };

describe('tenantPageTranslated (D6: lo no traducido no se ofrece en inglés)', () => {
  it('portada, secciones y fichas de local tienen versión inglesa', () => {
    expect(tenantPageTranslated('home')).toBe(true);
    expect(tenantPageTranslated('section')).toBe(true);
    expect(tenantPageTranslated('facility')).toBe(true);
  });

  it('el blog (listado y entradas) no tiene versión inglesa', () => {
    expect(tenantPageTranslated('blog_list')).toBe(false);
    expect(tenantPageTranslated('blog_post')).toBe(false);
  });

  it('una zona sin texto propio está traducida (todo es generado)', () => {
    expect(tenantPageTranslated('area', null)).toBe(true);
    expect(tenantPageTranslated('area', noText)).toBe(true);
  });

  it('una zona con texto propio no está traducida', () => {
    expect(tenantPageTranslated('area', { ...noText, intro: 'Trasteros en Mislata…' })).toBe(false);
    expect(tenantPageTranslated('area', { ...noText, nearestNote: 'El más cercano…' })).toBe(false);
    expect(
      tenantPageTranslated('area', {
        ...noText,
        faqs: [{ question: '¿Abrís los domingos?', answer: 'Sí.' }],
      }),
    ).toBe(false);
  });

  it('texto en blanco no cuenta como texto propio', () => {
    expect(areaPageHasOwnText({ intro: '  ', nearestNote: '', faqs: [] })).toBe(false);
  });
});

describe('tenantLanguageLinks', () => {
  const urls = { es: 'https://x.es/blog/a', en: 'https://x.es/l/en/blog/a' };

  it('traducida: canónica a sí misma y hreflang es/en/x-default', () => {
    expect(tenantLanguageLinks(urls, 'en', true)).toEqual({
      canonical: urls.en,
      languages: { es: urls.es, en: urls.en, 'x-default': urls.es },
    });
    expect(tenantLanguageLinks(urls, 'es', true).canonical).toBe(urls.es);
  });

  it('sin traducir: las dos con canónica a la española y sin hreflang', () => {
    expect(tenantLanguageLinks(urls, 'en', false)).toEqual({ canonical: urls.es });
    expect(tenantLanguageLinks(urls, 'es', false)).toEqual({ canonical: urls.es });
  });
});

describe('englishHomeTitle (título de /l/en)', () => {
  it('con localidad y precio si cabe', () => {
    expect(
      englishHomeTitle({ tenantName: 'GUÁRDALO', cities: ['Mislata'], fromPrice: '€25' }),
    ).toBe('Storage units in Mislata from €25/month · GUÁRDALO');
  });

  it('sin el precio si no cabe', () => {
    const t = englishHomeTitle({
      tenantName: 'Trasteros Ribera del Turia',
      cities: ['Mislata', 'Quart de Poblet'],
      fromPrice: '€25.50',
    });
    // Con las dos localidades pasa de 60: se queda con la primera.
    expect(t).toBe('Storage units in Mislata · Trasteros Ribera del Turia');
    expect(t.length).toBeLessThanOrEqual(ENGLISH_HOME_TITLE_MAX);
  });

  it('sin localidades', () => {
    expect(englishHomeTitle({ tenantName: 'Box', cities: [], fromPrice: null })).toBe(
      'Storage units · Box',
    );
  });

  it('nunca pasa de 60 caracteres ni lleva el título en español', () => {
    const t = englishHomeTitle({
      tenantName: 'Una empresa con un nombre comercial larguísimo de verdad, S.L.',
      cities: ['Valencia'],
      fromPrice: '€30',
    });
    expect(t.length).toBeLessThanOrEqual(ENGLISH_HOME_TITLE_MAX);
    expect(t.startsWith('Storage units')).toBe(true);
  });
});
