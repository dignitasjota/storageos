import { describe, expect, it } from 'vitest';

import {
  areaPageLinks,
  areaServedNames,
  cityPageOfFacility,
  cityPageReplacingFacility,
  facilityPagePath,
  parseAreaPageDraft,
  resolveAreaPages,
  wordCount,
  type PublicAreaPageContentDto,
} from './area-pages';

const fac = (id: string, city: string | null, publicSlug: string | null = id) => ({
  id,
  city,
  publicSlug,
});
const content = (
  slug: string,
  extra: Partial<PublicAreaPageContentDto> = {},
): PublicAreaPageContentDto => ({
  slug,
  name: slug,
  facilityIds: [],
  nearestNote: null,
  intro: null,
  nearbyAreas: [],
  faqs: [],
  seoTitle: null,
  seoDescription: null,
  ...extra,
});

describe('páginas de zona', () => {
  it('con un solo local, la ciudad lleva a la portada', () => {
    const [page] = resolveAreaPages([fac('a', 'Mislata')], []);
    expect(page).toMatchObject({ slug: 'mislata', redirect: { to: 'home' }, indexable: false });
  });

  it('una ciudad con un solo local se queda con la ficha y la ficha redirige a ella', () => {
    const pages = resolveAreaPages(
      [fac('a', 'Mislata', 'centro-mislata'), fac('b', 'Valencia'), fac('c', 'valencia')],
      [content('mislata', { intro: 'Texto' })],
    );
    const mislata = pages.find((p) => p.slug === 'mislata');
    expect(mislata).toMatchObject({ redirect: null, indexable: true });
    expect(mislata?.soleFacility?.id).toBe('a');
    expect(cityPageReplacingFacility(pages, 'a')?.content?.intro).toBe('Texto');
    expect(cityPageReplacingFacility(pages, 'b')).toBeNull();
    expect(cityPageOfFacility(pages, 'a')).toBeNull();
    expect(cityPageOfFacility(pages, 'b')?.slug).toBe('valencia');
    expect(pages.find((p) => p.slug === 'valencia')).toMatchObject({
      redirect: null,
      soleFacility: null,
      indexable: true,
    });
    expect(areaPageLinks(pages).map((l) => l.path)).toEqual([
      'trasteros-en-mislata',
      'trasteros-en-valencia',
    ]);
  });

  it('una zona cercana solo se indexa con texto propio suficiente', () => {
    const long = Array.from({ length: 130 }, (_, i) => `palabra${i}`).join(' ');
    const pages = resolveAreaPages(
      [fac('a', 'Mislata')],
      [
        content('paterna', { facilityIds: ['a'], intro: long }),
        content('xirivella', { facilityIds: ['a'], intro: 'poco texto' }),
        content('torrent', { facilityIds: ['otro'] }),
      ],
    );
    expect(pages.find((p) => p.slug === 'paterna')).toMatchObject({
      kind: 'nearby',
      indexable: true,
    });
    expect(pages.find((p) => p.slug === 'xirivella')?.indexable).toBe(false);
    // Sin locales que mostrar no existe.
    expect(pages.find((p) => p.slug === 'torrent')).toBeUndefined();
  });

  it('cuenta palabras sin signos sueltos', () => {
    expect(wordCount('Trasteros en Mislata — desde 39 €')).toBe(5);
    expect(wordCount(null)).toBe(0);
  });
});

describe('página de ciudad propia con un solo local (SEO web D1)', () => {
  const on = { cityPageForSingleFacility: true };

  it('con la opción apagada no cambia nada: la ciudad lleva a la portada', () => {
    const [page] = resolveAreaPages([fac('a', 'Mislata', 'mislata')], [], {
      cityPageForSingleFacility: false,
    });
    expect(page).toMatchObject({
      slug: 'mislata',
      redirect: { to: 'home' },
      indexable: false,
      soleFacility: null,
    });
  });

  it('con la opción encendida, la ciudad es la página con reserva e indexable', () => {
    const [page] = resolveAreaPages([fac('a', 'Mislata', 'mislata')], [], on);
    expect(page).toMatchObject({ slug: 'mislata', kind: 'city', redirect: null, indexable: true });
    // La ficha del único local queda apuntada a la página de la ciudad.
    expect(page?.soleFacility?.id).toBe('a');
  });

  it('la ficha se redirige a la ciudad solo con la opción encendida', () => {
    const on1 = resolveAreaPages([fac('a', 'Mislata', 'mislata')], [], on);
    expect(cityPageReplacingFacility(on1, 'a')?.slug).toBe('mislata');
    const off1 = resolveAreaPages([fac('a', 'Mislata', 'mislata')], [], {});
    expect(cityPageReplacingFacility(off1, 'a')).toBeNull();
  });

  it('sin dirección pública del local, la ciudad es página sin ficha propia', () => {
    const [page] = resolveAreaPages([fac('a', 'Mislata', null)], [], on);
    expect(page).toMatchObject({ redirect: null, indexable: true, soleFacility: null });
  });

  it('la opción no cambia el caso de varios locales', () => {
    const withOpt = resolveAreaPages([fac('a', 'Mislata'), fac('b', 'Valencia')], [], on);
    const without = resolveAreaPages([fac('a', 'Mislata'), fac('b', 'Valencia')], []);
    expect(withOpt).toEqual(without);
    expect(withOpt.every((p) => p.redirect === null)).toBe(true);
  });

  it('sin locales no hay páginas de ciudad, con o sin la opción', () => {
    expect(resolveAreaPages([], [], on)).toEqual([]);
  });

  it('la página de la ciudad sale en los enlaces del pie', () => {
    const pages = resolveAreaPages([fac('a', 'Mislata', 'mislata')], [], on);
    expect(areaPageLinks(pages).map((l) => l.path)).toEqual(['trasteros-en-mislata']);
  });
});

describe('borrador con IA de una página de zona', () => {
  it('lee el JSON aunque venga entre texto y recorta a los límites', () => {
    const text = `Aquí tienes:\n\`\`\`json\n${JSON.stringify({
      intro: 'Texto de la zona.',
      nearestNote: 'A 8 km.',
      nearbyAreas: ['Xirivella', '', 'x'.repeat(80)],
      faqs: [{ question: '¿Hay furgoneta?', answer: 'Sí.' }, { question: 'Mal' }],
      seoTitle: 'Trasteros cerca de Paterna '.repeat(5),
      seoDescription: 'Descripción',
    })}\n\`\`\``;
    const draft = parseAreaPageDraft(text, 'nearby');
    expect(draft?.intro).toBe('Texto de la zona.');
    expect(draft?.nearestNote).toBe('A 8 km.');
    expect(draft?.nearbyAreas).toHaveLength(2);
    expect(draft?.nearbyAreas[1]!.length).toBeLessThanOrEqual(60);
    expect(draft?.faqs).toEqual([{ question: '¿Hay furgoneta?', answer: 'Sí.' }]);
    expect(draft?.seoTitle!.length).toBeLessThanOrEqual(70);
  });

  it('una ciudad no lleva nota del local más cercano; sin intro no hay borrador', () => {
    expect(
      parseAreaPageDraft('{"intro":"Hola","nearestNote":"x"}', 'city')?.nearestNote,
    ).toBeNull();
    expect(parseAreaPageDraft('{"faqs":[]}', 'city')).toBeNull();
    expect(parseAreaPageDraft('no es json', 'city')).toBeNull();
  });
});

describe('areaServedNames (D11: sin afirmar presencia)', () => {
  it('una zona cercana no se declara como área servida por sí sola', () => {
    expect(areaServedNames({ kind: 'nearby', name: 'Valencia' }, ['Paterna'])).toEqual(['Paterna']);
  });

  it('una ciudad con local sí se declara, con las zonas del negocio', () => {
    expect(areaServedNames({ kind: 'city', name: 'Mislata' }, ['Xirivella'])).toEqual([
      'Mislata',
      'Xirivella',
    ]);
  });
});

describe('facilityPagePath (dirección pública del local)', () => {
  const mislata = { id: 'a', city: 'Mislata', publicSlug: 'mislata' };
  const valencia1 = { id: 'b', city: 'Valencia', publicSlug: 'valencia-centro' };
  const valencia2 = { id: 'c', city: 'Valencia', publicSlug: 'valencia-puerto' };

  it('un solo local sin página de ciudad: la portada', () => {
    expect(facilityPagePath(mislata, [mislata])).toBe('');
  });

  it('un solo local con la página de ciudad (D1): la página de la ciudad', () => {
    expect(facilityPagePath(mislata, [mislata], { cityPageForSingleFacility: true })).toBe(
      'trasteros-en-mislata',
    );
  });

  it('único local de su ciudad entre varios: la página de la ciudad', () => {
    expect(facilityPagePath(mislata, [mislata, valencia1, valencia2])).toBe('trasteros-en-mislata');
  });

  it('varios locales en la ciudad: su ficha', () => {
    expect(facilityPagePath(valencia1, [mislata, valencia1, valencia2])).toBe('valencia-centro');
  });

  it('sin ficha pública: null', () => {
    const sinSlug = { id: 'd', city: 'Valencia', publicSlug: null };
    expect(facilityPagePath(sinSlug, [valencia1, sinSlug])).toBeNull();
  });
});
