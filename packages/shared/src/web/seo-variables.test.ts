import { describe, expect, it } from 'vitest';

import { fillAreaContent } from './area-pages';
import { fillLandingTexts } from './seo-texts';
import {
  fillSeoVariables,
  formatEuroEs,
  hasSeoVariables,
  unknownSeoVariables,
  openingHoursLineEs,
  ownOrGenerated,
  seoVariablesFor,
  type SeoTextVariables,
} from './seo-variables';

import type { PublicLandingDto } from '../landing/types';

const all: SeoTextVariables = {
  precio_desde: '48,40 €',
  horario: 'lun.–vie. 09:00–20:00',
  ciudad: 'Mislata',
  local: 'Guárdalo Mislata',
};
const none: SeoTextVariables = { precio_desde: null, horario: null, ciudad: null, local: null };

describe('fillSeoVariables', () => {
  it('pone los datos reales', () => {
    expect(fillSeoVariables('Trasteros en {ciudad} desde {precio_desde}/mes', all)).toBe(
      'Trasteros en Mislata desde 48,40 €/mes',
    );
    expect(fillSeoVariables('{local}: abierto {horario}.', all)).toBe(
      'Guárdalo Mislata: abierto lun.–vie. 09:00–20:00.',
    );
  });

  it('sin variables devuelve el mismo texto; null sigue null', () => {
    expect(fillSeoVariables('Trasteros {baratos}', none)).toBe('Trasteros {baratos}');
    expect(fillSeoVariables(null, all)).toBeNull();
  });

  it('sin precio quita «desde {precio_desde}/mes» entero', () => {
    expect(
      fillSeoVariables('Trasteros en {ciudad} desde {precio_desde}/mes · Guárdalo', {
        ...all,
        precio_desde: null,
      }),
    ).toBe('Trasteros en Mislata · Guárdalo');
    expect(
      fillSeoVariables('Desde {precio_desde} al mes (IVA incl.) en {ciudad}.', {
        ...all,
        precio_desde: null,
      }),
    ).toBe('En Mislata.');
  });

  it('sin precio, una frase que empieza por «Desde» se quita entera', () => {
    expect(
      fillSeoVariables('Cerca de Valencia. Desde {precio_desde}/mes y reserva online.', none),
    ).toBe('Cerca de Valencia.');
    expect(
      fillSeoVariables(
        'Hay varios tamaños, desde {precio_desde} al mes con el IVA incluido.',
        none,
      ),
    ).toBe('Hay varios tamaños.');
  });

  it('sin horario quita la frase que lo contiene', () => {
    expect(
      fillSeoVariables('Trasteros en {ciudad}. Nuestro horario es {horario}. Reserva online.', {
        ...all,
        horario: null,
      }),
    ).toBe('Trasteros en Mislata. Reserva online.');
  });

  it('sin horario quita la etiqueta y el trozo en una frase con separadores', () => {
    expect(fillSeoVariables('Horario: {horario}', { ...all, horario: null })).toBe('');
    expect(
      fillSeoVariables('{local} · Horario: {horario} · Reserva online', {
        ...all,
        horario: null,
      }),
    ).toBe('Guárdalo Mislata · Reserva online');
    expect(
      fillSeoVariables('Trasteros en Mislata, abiertos {horario}', { ...all, horario: null }),
    ).toBe('Trasteros en Mislata');
  });

  it('dentro de un paréntesis quita el paréntesis', () => {
    expect(fillSeoVariables('Trasteros ({precio_desde}) en Mislata', none)).toBe(
      'Trasteros en Mislata',
    );
  });

  it('nunca deja llaves de variables conocidas', () => {
    const texts = [
      'Trasteros en {ciudad} desde {precio_desde}/mes · {local}',
      '{local}',
      'Horario {horario}. Precio {precio_desde}. Zona {ciudad}.',
      'Alquila en {local} ({ciudad}), {horario}; desde {precio_desde} IVA incluido',
    ];
    for (const t of texts) {
      const out = fillSeoVariables(t, none);
      expect(out).not.toMatch(/\{(precio_desde|horario|ciudad|local)\}/);
      expect(out).not.toMatch(/\s{2}|\(\s*\)|^[\s,·]|[\s,·]$/);
    }
  });
});

describe('fillSeoVariables: casos de la revisión 2', () => {
  it('admite mayúsculas y espacios dentro de las llaves', () => {
    expect(fillSeoVariables('Trasteros en {Ciudad} desde { precio_desde }/mes', all)).toBe(
      'Trasteros en Mislata desde 48,40 €/mes',
    );
    expect(hasSeoVariables('{ CIUDAD }')).toBe(true);
  });

  it('avisa de lo que parece una variable y no lo es', () => {
    expect(unknownSeoVariables('Trasteros {precio} y {promo} en {ciudad}')).toEqual([
      '{precio}',
      '{promo}',
    ]);
    expect(unknownSeoVariables('Trasteros en {Ciudad}')).toEqual([]);
    expect(unknownSeoVariables(null)).toEqual([]);
  });

  it('una variable sin dato en medio de una frase quita la frase, no deja una rota', () => {
    expect(fillSeoVariables('Un trastero cuesta {precio_desde} al mes.', none)).toBe('');
    expect(
      fillSeoVariables('El centro {local} abre {horario} y cuesta desde {precio_desde}.', none),
    ).toBe('');
    expect(
      fillSeoVariables('Trasteros en Mislata. Un trastero cuesta {precio_desde} al mes.', none),
    ).toBe('Trasteros en Mislata.');
    expect(ownOrGenerated('Un trastero cuesta {precio_desde} al mes.', 'Generado', none)).toBe(
      'Generado',
    );
  });

  it('una variable al principio se quita con su separador y el texto empieza en mayúscula', () => {
    expect(fillSeoVariables('{ciudad}: trasteros baratos', none)).toBe('Trasteros baratos');
    expect(fillSeoVariables('Trasteros {local}', none)).toBe('Trasteros');
  });

  it('un local por abrir no tiene {horario}', () => {
    const wd = { open: '09:00', close: '20:00' };
    expect(
      seoVariablesFor([
        {
          name: 'A',
          city: 'Mislata',
          preOpening: true,
          openingHours: { mon: wd, tue: wd, wed: wd, thu: wd, fri: wd, sat: null, sun: null },
          unitTypes: [],
        },
      ]).horario,
    ).toBeNull();
  });

  it('un tamaño a 0 € no da precio', () => {
    expect(
      seoVariablesFor([
        { name: 'A', city: 'Mislata', unitTypes: [{ available: 2, priceMonthly: 0 }] },
      ]).precio_desde,
    ).toBeNull();
  });
});

describe('ownOrGenerated (H1)', () => {
  it('vacío o solo variables sin dato → el generado', () => {
    expect(ownOrGenerated(null, 'Trasteros en Mislata', all)).toBe('Trasteros en Mislata');
    expect(ownOrGenerated('   ', 'Trasteros en Mislata', all)).toBe('Trasteros en Mislata');
    expect(ownOrGenerated('{local}', 'Generado', none)).toBe('Generado');
  });
  it('con texto propio, el propio con sus datos', () => {
    expect(ownOrGenerated('Trasteros cerca de Valencia en {local}', 'G', all)).toBe(
      'Trasteros cerca de Valencia en Guárdalo Mislata',
    );
  });
});

describe('datos de las variables', () => {
  it('formatEuroEs', () => {
    expect(formatEuroEs(48.4)).toBe('48,40 €');
    expect(formatEuroEs(1234.5)).toBe('1.234,50 €');
  });

  it('openingHoursLineEs agrupa días y quita los cerrados', () => {
    const wd = { open: '09:00', close: '20:00' };
    expect(
      openingHoursLineEs({
        mon: wd,
        tue: wd,
        wed: wd,
        thu: wd,
        fri: wd,
        sat: { open: '10:00', close: '14:00' },
        sun: null,
      }),
    ).toBe('lun.–vie. 09:00–20:00; sáb. 10:00–14:00');
    expect(openingHoursLineEs({}, ['24h'])).toBe('24 horas, todos los días');
    expect(openingHoursLineEs({})).toBeNull();
    const all7 = { mon: wd, tue: wd, wed: wd, thu: wd, fri: wd, sat: wd, sun: wd };
    expect(openingHoursLineEs(all7)).toBe('todos los días 09:00–20:00');
  });

  it('seoVariablesFor: precio con IVA de lo disponible, local y ciudad', () => {
    const f = {
      name: 'Mislata',
      city: 'Mislata',
      openingHours: { mon: { open: '09:00', close: '20:00' } },
      unitTypes: [
        { available: 0, priceMonthly: 20, taxRate: 21 },
        { available: 2, priceMonthly: 40, taxRate: 21 },
      ],
    };
    expect(seoVariablesFor([f], { city: 'Valencia' })).toEqual({
      precio_desde: '48,40 €',
      horario: 'lun. 09:00–20:00',
      ciudad: 'Valencia',
      local: 'Mislata',
    });
    const soldOut = { ...f, unitTypes: [{ available: 0, priceMonthly: 20 }] };
    expect(seoVariablesFor([soldOut]).precio_desde).toBeNull();
    expect(hasSeoVariables('Hola {ciudad}')).toBe(true);
    expect(hasSeoVariables('Hola {otra}')).toBe(false);
  });
});

describe('fillAreaContent y fillLandingTexts', () => {
  const facility = {
    id: 'f1',
    publicSlug: 'mislata',
    name: 'Mislata',
    city: 'Mislata',
    openingHours: {},
    features: [] as string[],
    unitTypes: [{ id: 't', name: 'S', available: 1, priceMonthly: 40, taxRate: 21, areaM2: 2 }],
    seoTitle: 'Trasteros en {ciudad} desde {precio_desde}',
    seoDescription: 'Abiertos {horario}. Reserva online.',
  };

  it('rellena intro, nota, preguntas, títulos y H1; quita la pregunta que queda vacía', () => {
    const out = fillAreaContent(
      {
        slug: 'valencia',
        name: 'Valencia',
        facilityIds: ['f1'],
        nearestNote: 'El centro más cercano es {local}.',
        intro: 'Desde {precio_desde} al mes. Horario: {horario}.',
        nearbyAreas: [],
        faqs: [
          { question: '¿Precio?', answer: 'Desde {precio_desde}/mes.' },
          { question: '¿Horario?', answer: '{horario}' },
        ],
        seoTitle: 'Trasteros cerca de {ciudad}',
        seoDescription: null,
        h1: 'Trasteros cerca de {ciudad} en {local}',
      },
      seoVariablesFor([facility], { city: 'Valencia' }),
    );
    expect(out.h1).toBe('Trasteros cerca de Valencia en Mislata');
    expect(out.nearestNote).toBe('El centro más cercano es Mislata.');
    expect(out.intro).toBe('Desde 48,40 € al mes.');
    expect(out.faqs).toEqual([{ question: '¿Precio?', answer: 'Desde 48,40 €/mes.' }]);
    expect(out.seoTitle).toBe('Trasteros cerca de Valencia');
  });

  it('fillLandingTexts rellena la ficha de cada local con sus datos', () => {
    const data = {
      webHeadline: 'Trasteros en {ciudad}',
      webAbout: null,
      webSeo: { homeTitle: '{local} desde {precio_desde}' },
      facilities: [facility],
    } as unknown as PublicLandingDto;
    const out = fillLandingTexts(data);
    expect(out.webHeadline).toBe('Trasteros en Mislata');
    expect(out.webSeo?.homeTitle).toBe('Mislata desde 48,40 €');
    expect(out.facilities[0]?.seoTitle).toBe('Trasteros en Mislata desde 48,40 €');
    expect(out.facilities[0]?.seoDescription).toBe('Reserva online.');
  });
});
