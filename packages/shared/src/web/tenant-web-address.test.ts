import { describe, expect, it } from 'vitest';

import {
  tenantWebAddress,
  tenantWebBaseUrl,
  tenantWebHostOf,
  tenantWebLanguages,
  tenantWebOriginOf,
  tenantWebUrl,
  type TenantWebFacility,
  type TenantWebSite,
} from './tenant-web-address';

const PLATFORM = 'https://trasteros.pro';
const own: TenantWebSite = {
  slug: 'guardalo',
  customDomain: 'guardalobox.es',
  subdomainReady: true,
  platformUrl: PLATFORM,
};
const sub: TenantWebSite = {
  slug: 'garcia',
  customDomain: null,
  subdomainReady: true,
  platformUrl: PLATFORM,
};
const plain: TenantWebSite = {
  slug: 'garcia',
  customDomain: null,
  subdomainReady: false,
  platformUrl: PLATFORM,
};

describe('dónde vive la web del negocio', () => {
  it('dominio propio > subdominio listo > /s/<slug>', () => {
    expect(tenantWebHostOf(own)).toBe('guardalobox.es');
    expect(tenantWebHostOf(sub)).toBe('garcia.trasteros.pro');
    expect(tenantWebHostOf(plain)).toBeNull();
    expect(tenantWebBaseUrl(own)).toBe('https://guardalobox.es');
    expect(tenantWebBaseUrl(sub)).toBe('https://garcia.trasteros.pro');
    expect(tenantWebBaseUrl(plain)).toBe('https://trasteros.pro/s/garcia');
  });

  it('el subdominio usa el protocolo y el puerto de la plataforma; el dominio propio, https', () => {
    const dev = { ...sub, platformUrl: 'http://localhost:3000/' };
    expect(tenantWebOriginOf(dev)).toBe('http://garcia.localhost:3000');
    expect(tenantWebOriginOf({ ...own, platformUrl: 'http://localhost:3000' })).toBe(
      'https://guardalobox.es',
    );
    // Un host ya resuelto que es un subdominio de la plataforma (la web lo pasa así).
    expect(
      tenantWebOriginOf({
        slug: 'garcia',
        customDomain: 'garcia.localhost:3000',
        subdomainReady: false,
        platformUrl: 'http://localhost:3000',
      }),
    ).toBe('http://garcia.localhost:3000');
  });
});

describe('tenantWebAddress', () => {
  it('portada: con barra en un host, sin barra en la plataforma', () => {
    expect(tenantWebAddress(own, { kind: 'home' })).toEqual({
      url: 'https://guardalobox.es/',
      path: '/',
      href: 'https://guardalobox.es/',
    });
    expect(tenantWebAddress(plain, { kind: 'home' })).toEqual({
      url: 'https://trasteros.pro/s/garcia',
      path: '/s/garcia',
      href: '/s/garcia',
    });
    expect(tenantWebAddress(own, { kind: 'home' }, 'en')?.url).toBe('https://guardalobox.es/l/en');
    expect(tenantWebAddress(plain, { kind: 'home' }, 'en')?.path).toBe('/s/garcia/l/en');
  });

  it('precios y contacto solo existen en un host', () => {
    expect(tenantWebAddress(own, { kind: 'section', section: 'precios' })?.url).toBe(
      'https://guardalobox.es/precios',
    );
    expect(tenantWebAddress(sub, { kind: 'section', section: 'contacto' }, 'en')?.url).toBe(
      'https://garcia.trasteros.pro/l/en/contacto',
    );
    expect(tenantWebAddress(plain, { kind: 'section', section: 'precios' })).toBeNull();
  });

  it('blog, entrada, ciudad, página y landing', () => {
    expect(tenantWebAddress(plain, { kind: 'blog' }, 'en')?.path).toBe('/s/garcia/l/en/blog');
    expect(tenantWebAddress(own, { kind: 'post', slug: 'cómo elegir' })?.url).toBe(
      'https://guardalobox.es/blog/c%C3%B3mo%20elegir',
    );
    expect(tenantWebAddress(own, { kind: 'city', city: 'Alcalá de Henares' })?.url).toBe(
      'https://guardalobox.es/trasteros-en-alcala-de-henares',
    );
    expect(tenantWebAddress(sub, { kind: 'page', slug: 'centro' }, 'en')?.url).toBe(
      'https://garcia.trasteros.pro/l/en/centro',
    );
    // Las landings y los legales solo existen en español.
    expect(tenantWebAddress(own, { kind: 'promo', slug: 'verano' }, 'en')?.url).toBe(
      'https://guardalobox.es/promo/verano',
    );
    // Dirección corta de la landing: solo en su web, no en la plataforma.
    expect(tenantWebAddress(sub, { kind: 'promo', slug: 'verano', shortPath: true })?.url).toBe(
      'https://garcia.trasteros.pro/verano',
    );
    expect(tenantWebAddress(plain, { kind: 'promo', slug: 'verano', shortPath: true })?.path).toBe(
      '/s/garcia/promo/verano',
    );
    expect(tenantWebAddress(plain, { kind: 'legal', doc: 'cookies' }, 'en')?.url).toBe(
      'https://trasteros.pro/s/garcia/cookies',
    );
    expect(tenantWebAddress(own, { kind: 'shareImage' })?.url).toBe(
      'https://guardalobox.es/share_image',
    );
  });

  it('local: la ciudad lo sustituye (único de su ciudad o D1), la portada o su ficha', () => {
    const one: TenantWebFacility = { id: 'a', city: 'Mislata', publicSlug: 'mislata' };
    // Un solo local, sin D1: la portada.
    expect(tenantWebAddress(own, { kind: 'facility', facility: one, facilities: [one] })?.url).toBe(
      'https://guardalobox.es/',
    );
    // Un solo local con D1: su página de ciudad.
    expect(
      tenantWebAddress(own, {
        kind: 'facility',
        facility: one,
        facilities: [one],
        cityPageForSingleFacility: true,
      })?.url,
    ).toBe('https://guardalobox.es/trasteros-en-mislata');
    // Dos locales en la misma ciudad: cada uno su ficha.
    const a: TenantWebFacility = { id: 'a', city: 'Valencia', publicSlug: 'centro' };
    const b: TenantWebFacility = { id: 'b', city: 'Valencia', publicSlug: 'puerto' };
    // Uno solo en otra ciudad: la página de su ciudad.
    const c: TenantWebFacility = { id: 'c', city: 'Paterna', publicSlug: 'paterna' };
    expect(
      tenantWebAddress(plain, { kind: 'facility', facility: a, facilities: [a, b, c] }, 'en')?.path,
    ).toBe('/s/garcia/l/en/centro');
    expect(
      tenantWebAddress(sub, { kind: 'facility', facility: c, facilities: [a, b, c] })?.url,
    ).toBe('https://garcia.trasteros.pro/trasteros-en-paterna');
    // Sin dirección pública: no tiene página.
    const hidden: TenantWebFacility = { id: 'd', city: 'Valencia', publicSlug: null };
    expect(
      tenantWebAddress(plain, { kind: 'facility', facility: hidden, facilities: [a, b, hidden] }),
    ).toBeNull();
  });

  it('reserva: /reservar[/<local>] en su web, /book/<slug> en la plataforma', () => {
    expect(
      tenantWebAddress(own, {
        kind: 'book',
        facilityId: 'f1',
        facilitySlug: 'mislata',
        unitTypeId: 't1',
        coupon: 'VERANO',
        months: 3,
      })?.url,
    ).toBe('https://guardalobox.es/reservar/mislata?unitTypeId=t1&coupon=VERANO&months=3');
    expect(
      tenantWebAddress(sub, { kind: 'book', facilityId: 'f1', facilitySlug: null }, 'en')?.url,
    ).toBe('https://garcia.trasteros.pro/reservar/l/en?facilityId=f1');
    expect(
      tenantWebAddress(
        plain,
        { kind: 'book', facilityId: 'f1', unitTypeId: 't1', waitlist: true, coupon: 'X' },
        'en',
      ),
    ).toEqual({
      url: 'https://trasteros.pro/book/garcia/l/en?facilityId=f1&unitTypeId=t1&waitlist=1#waitlist',
      path: '/book/garcia/l/en?facilityId=f1&unitTypeId=t1&waitlist=1#waitlist',
      href: '/book/garcia/l/en?facilityId=f1&unitTypeId=t1&waitlist=1#waitlist',
    });
    expect(tenantWebAddress(plain, { kind: 'book', utm: { utm_source: 'flyer' } })?.href).toBe(
      '/book/garcia?utm_source=flyer',
    );
  });

  it('tenantWebUrl cae en la portada si la página no existe', () => {
    expect(tenantWebUrl(plain, { kind: 'section', section: 'precios' }).path).toBe('/s/garcia');
  });

  it('hreflang: es, en y x-default de la misma página; nada sin versión inglesa', () => {
    expect(tenantWebLanguages(own, { kind: 'section', section: 'precios' })).toEqual({
      es: 'https://guardalobox.es/precios',
      en: 'https://guardalobox.es/l/en/precios',
      'x-default': 'https://guardalobox.es/precios',
    });
    expect(tenantWebLanguages(plain, { kind: 'home' })).toEqual({
      es: 'https://trasteros.pro/s/garcia',
      en: 'https://trasteros.pro/s/garcia/l/en',
      'x-default': 'https://trasteros.pro/s/garcia',
    });
    expect(tenantWebLanguages(own, { kind: 'legal', doc: 'privacidad' })).toBeNull();
    expect(tenantWebLanguages(plain, { kind: 'section', section: 'contacto' })).toBeNull();
  });
});
