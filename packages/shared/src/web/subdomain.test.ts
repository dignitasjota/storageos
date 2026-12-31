import { describe, expect, it } from 'vitest';

import { decideWebIndexing, subdomainServesWeb } from './indexing';
import {
  isReservedTenantSlug,
  legacySiteRest,
  legacySiteTarget,
  replacedFacilityPath,
  RESERVED_TENANT_SLUGS,
  subdomainIsReady,
  subdomainRedirectTarget,
  tenantSubdomainOf,
  UpdateSubdomainSettingsSchema,
  WILDCARD_CHECK_PREFIX,
} from './subdomain';

const PLATFORM = 'trasteros.pro';

describe('identificadores reservados', () => {
  it('todos los de la lista de D4 están reservados', () => {
    const decided = [
      'api',
      'www',
      'app',
      'mail',
      'admin',
      'web',
      'static',
      'cdn',
      'files',
      'smtp',
      'ns',
      'ftp',
      'status',
      'docs',
      'help',
      'support',
      'staging',
      'api-staging',
      'files-staging',
      'mail-staging',
      'dev',
      'test',
      'demo',
    ];
    expect([...RESERVED_TENANT_SLUGS].sort()).toEqual([...decided].sort());
    for (const slug of decided) expect(isReservedTenantSlug(slug)).toBe(true);
  });

  it('un nombre normal no está reservado, y se compara sin mayúsculas', () => {
    expect(isReservedTenantSlug('guardalo')).toBe(false);
    expect(isReservedTenantSlug('mislata-trasteros')).toBe(false);
    expect(isReservedTenantSlug('API')).toBe(true);
  });
});

describe('tenantSubdomainOf', () => {
  it('saca el identificador de <slug>.<plataforma>', () => {
    expect(tenantSubdomainOf('guardalo.trasteros.pro', PLATFORM)).toBe('guardalo');
    expect(tenantSubdomainOf('Guardalo.Trasteros.PRO', PLATFORM)).toBe('guardalo');
  });

  it('ignora el puerto (desarrollo: slug.localhost:3000)', () => {
    expect(tenantSubdomainOf('demo-x.localhost:3100', 'localhost:3000')).toBe('demo-x');
    expect(tenantSubdomainOf('localhost:3000', 'localhost:3000')).toBeNull();
  });

  it('no es subdominio de negocio: la raíz, un dominio ajeno, varios niveles o un reservado', () => {
    expect(tenantSubdomainOf('trasteros.pro', PLATFORM)).toBeNull();
    expect(tenantSubdomainOf('guardalo.es', PLATFORM)).toBeNull();
    expect(tenantSubdomainOf('a.b.trasteros.pro', PLATFORM)).toBeNull();
    expect(tenantSubdomainOf('api.trasteros.pro', PLATFORM)).toBeNull();
    expect(tenantSubdomainOf('www.trasteros.pro', PLATFORM)).toBeNull();
    expect(tenantSubdomainOf('', PLATFORM)).toBeNull();
  });

  it('un host que solo termina igual (sin punto) no cuenta', () => {
    expect(tenantSubdomainOf('guardalotrasteros.pro', PLATFORM)).toBeNull();
  });
});

describe('legacySiteRest y destino del 308 de /s/<slug>', () => {
  it('quita el prefijo y la barra final', () => {
    expect(legacySiteRest('/s/guardalo', 'guardalo')).toBe('/');
    expect(legacySiteRest('/s/guardalo/', 'guardalo')).toBe('/');
    expect(legacySiteRest('/s/guardalo/aviso-legal', 'guardalo')).toBe('/aviso-legal');
    expect(legacySiteRest('/s/guardalo/l/en/', 'guardalo')).toBe('/l/en');
    expect(legacySiteRest('/s/otro', 'guardalo')).toBeNull();
    expect(legacySiteRest('/s/guardalox', 'guardalo')).toBeNull();
  });

  it('sin dominio propio: al subdominio del negocio con la misma ruta', () => {
    expect(
      legacySiteTarget({
        pathname: '/s/guardalo/mislata',
        search: '?utm_source=x',
        slug: 'guardalo',
        customDomain: null,
        platformHost: PLATFORM,
      }),
    ).toEqual({ host: 'guardalo.trasteros.pro', path: '/mislata?utm_source=x' });
  });

  it('con dominio propio verificado: a ese dominio, misma ruta y query', () => {
    expect(
      legacySiteTarget({
        pathname: '/s/guardalo/precios',
        search: '',
        slug: 'guardalo',
        customDomain: 'guardalo.es',
        platformHost: PLATFORM,
      }),
    ).toEqual({ host: 'guardalo.es', path: '/precios' });
  });

  it('barras repetidas o invertidas no pueden llevar a otro host', () => {
    expect(legacySiteRest('/s/garcia//evil.example', 'garcia')).toBe('/evil.example');
    expect(legacySiteRest('/s/garcia/\\evil.example', 'garcia')).toBe('/evil.example');
    const target = legacySiteTarget({
      pathname: '/s/garcia//evil.example',
      search: '',
      slug: 'garcia',
      customDomain: null,
      platformHost: PLATFORM,
    });
    expect(target).toEqual({ host: 'garcia.trasteros.pro', path: '/evil.example' });
    expect(new URL(target!.path, `https://${target!.host}`).host).toBe('garcia.trasteros.pro');
  });

  it('una ruta que no es de ese negocio no tiene destino', () => {
    expect(
      legacySiteTarget({
        pathname: '/login',
        search: '',
        slug: 'guardalo',
        customDomain: null,
        platformHost: PLATFORM,
      }),
    ).toBeNull();
  });

  it('subdominio con dominio propio: 308 a ese dominio con la misma ruta y query', () => {
    expect(
      subdomainRedirectTarget({
        customDomain: 'guardalo.es',
        pathname: '/reservar/mislata',
        search: '?unitTypeId=1',
      }),
    ).toEqual({ host: 'guardalo.es', path: '/reservar/mislata?unitTypeId=1' });
  });
});

describe('subdomainServesWeb (igual que un dominio propio)', () => {
  it('sirve si la web está publicada y el negocio no está de baja', () => {
    expect(subdomainServesWeb({ webPublished: true, status: 'active' })).toBe(true);
    expect(subdomainServesWeb({ webPublished: true, status: 'trial' })).toBe(true);
    expect(subdomainServesWeb({ webPublished: false, status: 'active' })).toBe(false);
  });

  it('suspendido: la sigue sirviendo (la web enseña «no disponible» a los 15 días); de baja: 404', () => {
    expect(subdomainServesWeb({ webPublished: true, status: 'suspended' })).toBe(true);
    expect(subdomainServesWeb({ webPublished: true, status: 'cancelled' })).toBe(false);
  });

  it('coincide con la regla de indexación en automático para negocios vivos', () => {
    for (const status of ['trial', 'active'] as const) {
      const live = decideWebIndexing({
        webPublished: true,
        status,
        isDemo: false,
        suspendedDays: null,
        mode: 'auto',
      });
      expect(subdomainServesWeb({ webPublished: true, status })).toBe(live.indexable);
    }
  });
});

describe('replacedFacilityPath (un salto a la página de la ciudad, D1)', () => {
  const map = { mislata: 'trasteros-en-mislata' };
  it('cambia la ficha sustituida, también en inglés', () => {
    expect(replacedFacilityPath('/mislata', map)).toBe('/trasteros-en-mislata');
    expect(replacedFacilityPath('/l/en/mislata', map)).toBe('/l/en/trasteros-en-mislata');
  });
  it('deja igual el resto', () => {
    expect(replacedFacilityPath('/', map)).toBe('/');
    expect(replacedFacilityPath('/paterna', map)).toBe('/paterna');
    expect(replacedFacilityPath('/blog/mislata', map)).toBe('/blog/mislata');
    expect(replacedFacilityPath('/mislata', undefined)).toBe('/mislata');
    expect(replacedFacilityPath('/constructor', {})).toBe('/constructor');
  });
});

describe('subdominio listo (comodín)', () => {
  it('sin comodín, solo cuenta el «Hecho» del panel', () => {
    expect(subdomainIsReady({ readyAt: null, wildcard: false })).toBe(false);
    expect(subdomainIsReady({ readyAt: undefined, wildcard: undefined })).toBe(false);
    expect(subdomainIsReady({ readyAt: new Date(), wildcard: false })).toBe(true);
    expect(subdomainIsReady({ readyAt: '2026-12-01T10:00:00.000Z', wildcard: null })).toBe(true);
  });

  it('con el comodín activo, todos los subdominios están listos', () => {
    expect(subdomainIsReady({ readyAt: null, wildcard: true })).toBe(true);
    expect(subdomainIsReady({ readyAt: new Date(), wildcard: true })).toBe(true);
  });

  it('el subdominio de prueba nunca es de un negocio reservado ni de la plataforma', () => {
    const host = `${WILDCARD_CHECK_PREFIX}0a1b2c3d4e5f.${PLATFORM}`;
    expect(tenantSubdomainOf(host, PLATFORM)).toBe('check-0a1b2c3d4e5f');
    expect(isReservedTenantSlug('check-0a1b2c3d4e5f')).toBe(false);
  });

  it('el ajuste solo admite un booleano', () => {
    expect(UpdateSubdomainSettingsSchema.safeParse({ wildcardEnabled: true }).success).toBe(true);
    expect(UpdateSubdomainSettingsSchema.safeParse({ wildcardEnabled: 'sí' }).success).toBe(false);
    expect(UpdateSubdomainSettingsSchema.safeParse({}).success).toBe(false);
  });
});
