import { proposalFromAudit, websPlanScopeOf } from '../improvements/seo-annotations.service';
import { buildMovers, moverWeight, type SerpRow } from '../improvements/seo-competition.logic';
import {
  parseCompetitorsCsv,
  parseDomainKeywordsCsv,
  parseSerpCsv,
  SistrixCsvError,
} from '../improvements/sistrix-csv.parser';

const row = (
  keywordId: string,
  rank: number,
  position: number,
  domain: string,
  url = `https://${domain}/`,
): SerpRow => ({
  keywordId,
  rank,
  sampleDate: rank === 1 ? '2026-11-24' : '2026-11-17',
  position,
  domain,
  url,
  title: null,
});

describe('competencia: quién sube y quién baja', () => {
  const domains = [
    { domain: 'guardalo.es', own: true, pathPrefix: null },
    { domain: 'rival.es', own: false, pathPrefix: null },
    { domain: 'directorio.es', own: false, pathPrefix: '/valencia/' },
  ];
  const keywords = new Map([
    ['k1', { keyword: 'trasteros valencia', group: 'Valencia' }],
    ['k2', { keyword: 'guardamuebles', group: null }],
  ]);

  it('compara las dos últimas muestras y cuenta entradas y salidas', () => {
    const r = buildMovers({
      domains,
      keywords,
      rows: [
        row('k1', 2, 8, 'guardalo.es'),
        row('k1', 1, 5, 'guardalo.es'),
        row('k1', 2, 3, 'rival.es'),
        row('k1', 1, 6, 'rival.es'),
        row('k1', 1, 12, 'directorio.es', 'https://directorio.es/valencia/centro'),
        // k2 solo tiene una muestra: no se compara.
        row('k2', 1, 4, 'guardalo.es'),
      ],
    });
    expect(r.withoutHistory).toBe(1);
    expect(r.from).toBe('2026-11-17');
    expect(r.to).toBe('2026-11-24');
    const mine = r.items.find((i) => i.domain === 'guardalo.es')!;
    expect(mine.diff).toBe(3);
    const rival = r.items.find((i) => i.domain === 'rival.es')!;
    expect(rival.diff).toBe(-3);
    // Entra en el directorio (antes no salía).
    const dir = r.items.find((i) => i.domain === 'directorio.es')!;
    expect(dir.previous).toBeNull();
    expect(dir.current).toBe(12);
    expect(moverWeight(dir)).toBe(20);
  });

  it('salir del top en una búsqueda sin competidores seguidos se ve (con las fechas de muestra)', () => {
    const sampleDates = new Map([
      ['k1', ['2026-11-24', '2026-11-17']],
      ['k2', ['2026-11-24']],
    ]);
    // En la última muestra no sale ningún dominio seguido: no llega ninguna fila suya.
    const left = buildMovers({
      domains,
      keywords,
      rows: [row('k1', 2, 8, 'guardalo.es')],
      sampleDates,
    });
    expect(left.withoutHistory).toBe(1);
    expect(left.items).toEqual([
      expect.objectContaining({ domain: 'guardalo.es', previous: 8, current: null }),
    ]);
    // Y al revés: entra de nuevo.
    const entered = buildMovers({
      domains,
      keywords,
      rows: [row('k1', 1, 6, 'guardalo.es')],
      sampleDates,
    });
    expect(entered.items).toEqual([
      expect.objectContaining({ domain: 'guardalo.es', previous: null, current: 6 }),
    ]);
  });

  it('un competidor de un directorio solo cuenta lo que cuelga de su ruta', () => {
    const r = buildMovers({
      domains,
      keywords,
      rows: [
        row('k1', 2, 5, 'directorio.es', 'https://directorio.es/madrid/centro'),
        row('k1', 1, 4, 'directorio.es', 'https://directorio.es/madrid/centro'),
        row('k1', 2, 9, 'guardalo.es'),
        row('k1', 1, 9, 'guardalo.es'),
      ],
    });
    expect(r.items.some((i) => i.domain === 'directorio.es')).toBe(false);
  });
});

describe('anotaciones propuestas desde el registro de actividad', () => {
  const at = new Date('2026-11-20T09:30:00Z');
  it('el SEO de la web propone un cambio de título', () => {
    const p = proposalFromAudit({
      id: 'a1',
      action: 'tenant.web_settings.changed',
      occurredAt: at,
      entityId: null,
      changes: { webSeo: { homeTitle: 'Nuevo' } },
    });
    expect(p).toMatchObject({
      sourceRef: 'a1',
      type: 'title_meta',
      changeDate: '2026-11-20',
      changeTime: '10:30',
      urls: ['/'],
    });
  });
  it('una entrada publicada es una página nueva con su dirección', () => {
    const p = proposalFromAudit({
      id: 'a2',
      action: 'blog_post.published',
      occurredAt: at,
      entityId: 'x',
      changes: { title: 'Cómo elegir trastero', isPublished: true, slug: 'como-elegir' },
    });
    expect(p).toMatchObject({ type: 'new_page', urls: ['/blog/como-elegir'] });
  });
  it('un borrador creado, un cambio de plantilla de otro tipo o una acción ajena no proponen nada', () => {
    expect(
      proposalFromAudit({
        id: 'a3',
        action: 'blog_post.created',
        occurredAt: at,
        entityId: null,
        changes: { title: 'x', isPublished: false },
      }),
    ).toBeNull();
    expect(
      proposalFromAudit({
        id: 'a4',
        action: 'tenant.web_settings.changed',
        occurredAt: at,
        entityId: null,
        changes: { webSections: {} },
      }),
    ).toBeNull();
    expect(
      proposalFromAudit({
        id: 'a5',
        action: 'user.invited',
        occurredAt: at,
        entityId: null,
        changes: {},
      }),
    ).toBeNull();
  });
  it('un cambio de dirección de una zona lleva sus direcciones reales y no es una redirección', () => {
    const p = proposalFromAudit({
      id: 'a6',
      action: 'area_page.slug_changed',
      occurredAt: at,
      entityId: null,
      changes: { name: 'Mislata', slug: { from: 'mislata', to: 'mislata-centro' } },
    });
    expect(p).toMatchObject({
      type: 'other',
      urls: ['/trasteros-en-mislata', '/trasteros-en-mislata-centro'],
    });
  });
  it('una zona publicada lleva /trasteros-en-<slug> (no la ficha del local)', () => {
    const created = proposalFromAudit({
      id: 'a7',
      action: 'area_page.created',
      occurredAt: at,
      entityId: 'z1',
      changes: { name: 'Mislata', slug: 'mislata', isPublished: true },
    });
    expect(created?.urls).toEqual(['/trasteros-en-mislata']);
    // Publicar desde «editar» no trae la dirección: se toma la de hoy.
    const published = proposalFromAudit(
      {
        id: 'a8',
        action: 'area_page.published',
        occurredAt: at,
        entityId: 'z1',
        changes: { name: 'Mislata', isPublished: true },
      },
      { path: '/trasteros-en-mislata', published: true },
    );
    expect(published?.urls).toEqual(['/trasteros-en-mislata']);
    const blog = proposalFromAudit(
      {
        id: 'a9',
        action: 'blog_post.published',
        occurredAt: at,
        entityId: 'b1',
        changes: { title: 'x', isPublished: true },
      },
      { path: '/blog/x', published: true },
    );
    expect(blog?.urls).toEqual(['/blog/x']);
  });
  it('el título de un borrador no se propone', () => {
    expect(
      proposalFromAudit(
        {
          id: 'a10',
          action: 'blog_post.seo_changed',
          occurredAt: at,
          entityId: 'b2',
          changes: { title: 'x', seo: { slug: 'x' } },
        },
        { path: '/blog/x', published: false },
      ),
    ).toBeNull();
  });
  it('el título de /precios o /contacto apunta a esa página', () => {
    const p = proposalFromAudit({
      id: 'a11',
      action: 'tenant.web_settings.changed',
      occurredAt: at,
      entityId: null,
      changes: {
        webSeo: { pricesTitle: 'x' },
        webSeoFields: ['pricesTitle', 'contactDescription'],
      },
    });
    expect(p?.urls).toEqual(['/precios', '/contacto']);
  });
  it('indexación, página de ciudad y dirección del local se proponen', () => {
    const idx = proposalFromAudit({
      id: 'a12',
      action: 'admin.tenant.web_indexing_changed',
      occurredAt: at,
      entityId: null,
      changes: { from: 'noindex', to: 'index' },
    });
    expect(idx).toMatchObject({ type: 'noindex', urls: [] });
    const fac = proposalFromAudit({
      id: 'a13',
      action: 'facility.updated',
      occurredAt: at,
      entityId: 'f1',
      changes: { name: 'Mislata', publicSlug: 'mislata-2' },
    });
    expect(fac).toMatchObject({ type: 'redirect', urls: ['/mislata-2'] });
    // Guardar el local sin cambiar su dirección no propone nada.
    expect(
      proposalFromAudit({
        id: 'a14',
        action: 'facility.updated',
        occurredAt: at,
        entityId: 'f1',
        changes: { name: 'Mislata', seoTitle: 'x' },
      }),
    ).toBeNull();
  });
});

describe('CSV de SISTRIX', () => {
  it('palabras de un dominio: cabeceras en español o inglés, ; o ,, sin repetidos', () => {
    const r = parseDomainKeywordsCsv(
      '﻿Palabra clave;Posición;URL;Volumen\ntrasteros valencia;3;https://a.es/valencia;900\nTRASTEROS VALENCIA;4;https://a.es/;900\nguardamuebles;x;;10\nalquiler trastero;12;;50',
    );
    expect(r.rows.map((x) => x.keyword)).toEqual(['trasteros valencia', 'alquiler trastero']);
    expect(r.skipped).toBe(2);
    const en = parseDomainKeywordsCsv('Keyword,Position,URL\ntrastero,5,https://a.es/');
    expect(en.rows).toEqual([{ keyword: 'trastero', position: 5, url: 'https://a.es/' }]);
  });
  it('sin las columnas de la palabra y la posición, explica qué falta', () => {
    expect(() => parseDomainKeywordsCsv('Nombre;Otra\na;b')).toThrow(SistrixCsvError);
  });
  it('resultados de una búsqueda: dominio de la URL si no hay columna, título opcional', () => {
    const r = parseSerpCsv(
      'Position;URL;Title\n1;https://www.rival.es/valencia;Trasteros en Valencia\n2;https://otra.es/;\n200;https://x.es/;fuera',
    );
    expect(r.rows).toEqual([
      {
        position: 1,
        domain: 'rival.es',
        url: 'https://www.rival.es/valencia',
        title: 'Trasteros en Valencia',
      },
      { position: 2, domain: 'otra.es', url: 'https://otra.es/', title: null },
    ]);
    expect(r.skipped).toBe(1);
  });
  it('competidores: dominios válidos y sin repetir', () => {
    const r = parseCompetitorsCsv(
      'Domain;Competence\nwww.rival.es;0.8\nrival.es;0.7\nno es dominio;1',
    );
    expect(r.rows).toEqual([{ domain: 'rival.es' }]);
    expect(r.skipped).toBe(2);
  });
  it('un fichero con demasiadas filas se rechaza', () => {
    const big = `Keyword;Position\n${Array.from({ length: 20_001 }, (_, i) => `k${i};1`).join('\n')}`;
    expect(() => parseDomainKeywordsCsv(big)).toThrow(/más de/);
  });
});

describe('CSV de SISTRIX (revisión 2)', () => {
  it('posiciones con «.0» o «,0» valen; con decimales o enormes, no', async () => {
    const { toInt } = await import('../improvements/sistrix-csv.parser');
    expect(toInt('10.0')).toBe(10);
    expect(toInt('3,0')).toBe(3);
    expect(toInt('1,5')).toBeNull();
    expect(toInt('9999999999999')).toBeNull();
    expect(toInt('')).toBeNull();
  });
  it('resultados de una búsqueda: sin posiciones repetidas y avisa si el fichero es de palabras', () => {
    const r = parseSerpCsv(
      'Posición;Dominio;URL\n1;a.es;https://a.es/\n1;b.es;https://b.es/\n2;c.es;',
    );
    expect(r.rows.map((x) => x.position)).toEqual([1, 2]);
    expect(r.skipped).toBe(1);
    expect(() =>
      parseSerpCsv('Keyword;Position;URL\nuno;1;https://a.es/\ndos;1;https://a.es/x'),
    ).toThrow(SistrixCsvError);
  });
  it('la codificación se detecta (UTF-8, UTF-16 y Latin-1)', async () => {
    const { decodeCsvBuffer } = await import('../improvements/seo-sistrix-csv.service');
    const text = 'Keyword;Posición\ntrasteros logroño;3';
    expect(decodeCsvBuffer(Buffer.from(text, 'utf8'))).toBe(text);
    expect(decodeCsvBuffer(Buffer.from(text, 'latin1'))).toBe(text);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    expect(decodeCsvBuffer(utf16)).toBe(text);
  });
});

describe('anotaciones de la web conectada con SEO Avanzado (revisión 2)', () => {
  const at = new Date('2026-12-02T10:00:00Z');
  it('el H1 de la portada, el dominio propio y las landings se proponen', () => {
    const h1 = proposalFromAudit({
      id: 'h1',
      action: 'tenant.web_settings.changed',
      occurredAt: at,
      entityId: 't',
      changes: { webHeadline: 'Trasteros en Mislata' },
    });
    expect(h1).toMatchObject({
      type: 'content',
      title: 'Cambio del H1 de la portada',
      urls: ['/'],
    });
    const on = proposalFromAudit({
      id: 'd1',
      action: 'admin.tenant.custom_domain_verified',
      occurredAt: at,
      entityId: 't',
      changes: { customDomain: 'guardalobox.es' },
    });
    expect(on).toMatchObject({
      type: 'redirect',
      title: 'Dominio propio activado: guardalobox.es',
    });
    const off = proposalFromAudit({
      id: 'd2',
      action: 'tenant.custom_domain_released',
      occurredAt: at,
      entityId: 't',
      changes: { customDomain: 'guardalobox.es' },
    });
    expect(off?.title).toContain('Dominio propio quitado');
    const landing = proposalFromAudit({
      id: 'l1',
      action: 'promo_landing.published',
      occurredAt: at,
      entityId: 'l',
      changes: { name: 'Verano', slug: 'verano', isActive: true },
    });
    expect(landing).toMatchObject({ type: 'new_page', urls: ['/promo/verano'] });
    expect(
      proposalFromAudit({
        id: 'l2',
        action: 'promo_landing.created',
        occurredAt: at,
        entityId: 'l',
        changes: { name: 'Borrador', slug: 'b', isActive: false },
      }),
    ).toBeNull();
  });

  it('la carga inicial del plan toca a trasteros.pro y a GUÁRDALO, y a nadie más', () => {
    expect(
      websPlanScopeOf({ tenantId: null, tenantSlug: null, primaryDomain: 'www.trasteros.pro' }, [
        'https://trasteros.pro',
      ]),
    ).toBe('saas');
    expect(
      websPlanScopeOf({ tenantId: 't', tenantSlug: 'guardalo', primaryDomain: 'guardalobox.es' }, [
        'https://trasteros.pro',
      ]),
    ).toBe('tenant');
    expect(
      websPlanScopeOf({ tenantId: null, tenantSlug: null, primaryDomain: 'guardalobox.es' }, [
        'https://trasteros.pro',
      ]),
    ).toBe('tenant');
    expect(
      websPlanScopeOf({ tenantId: 't2', tenantSlug: 'otro', primaryDomain: 'otro.es' }, [
        'https://trasteros.pro',
      ]),
    ).toBeNull();
    // Un negocio con el dominio de la plataforma como principal no es el proyecto del SaaS.
    expect(
      websPlanScopeOf({ tenantId: 't3', tenantSlug: 'x', primaryDomain: 'trasteros.pro' }, [
        'https://trasteros.pro',
      ]),
    ).toBeNull();
  });
});
