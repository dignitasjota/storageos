import { describe, expect, it } from 'vitest';

import {
  bannerAudienceCovers,
  bannerContentChanged,
  bannerMatchesTenant,
  bannerReachByState,
  comparePlatformBanners,
  PLATFORM_BANNER_AUDIENCE_STATES,
  serviceStatusBanner,
} from './banners';
import { UpsertPlatformBannerSchema } from './comms';

const b = (over: Partial<{ id: string; level: string; priority: number; at: string }>) => ({
  id: over.id ?? 'x',
  level: over.level ?? 'info',
  priority: over.priority ?? 0,
  contentUpdatedAt: over.at ?? '2026-12-01T10:00:00Z',
});

describe('comparePlatformBanners', () => {
  it('un crítico va antes que un informativo aunque este tenga más prioridad y sea más nuevo', () => {
    const info = b({ id: 'i', level: 'info', priority: 100, at: '2026-12-05T10:00:00Z' });
    const crit = b({ id: 'c', level: 'critical', priority: 0, at: '2026-12-01T10:00:00Z' });
    expect([info, crit].sort(comparePlatformBanners).map((x) => x.id)).toEqual(['c', 'i']);
  });

  it('a igual nivel manda la prioridad y luego el texto más reciente', () => {
    const a = b({ id: 'a', level: 'warning', priority: 5, at: '2026-12-01T10:00:00Z' });
    const c = b({ id: 'c', level: 'warning', priority: 5, at: '2026-12-03T10:00:00Z' });
    const d = b({ id: 'd', level: 'warning', priority: 9, at: '2026-11-01T10:00:00Z' });
    expect([a, c, d].sort(comparePlatformBanners).map((x) => x.id)).toEqual(['d', 'c', 'a']);
  });
});

describe('bannerMatchesTenant', () => {
  it('sin estados llega a todos salvo a los dados de baja y nunca a la demo', () => {
    const all = { plans: [], statuses: [] };
    expect(bannerMatchesTenant(all, { plan: 'pro', state: 'past_due' })).toBe(true);
    expect(bannerMatchesTenant(all, { plan: 'pro', state: 'cancelled' })).toBe(false);
    expect(bannerMatchesTenant(all, { plan: 'pro', state: 'active', demo: true })).toBe(false);
  });

  it('dirige por plan y por situación concreta', () => {
    const due = { plans: ['pro'], statuses: ['past_due', 'read_only'] };
    expect(bannerMatchesTenant(due, { plan: 'pro', state: 'read_only' })).toBe(true);
    expect(bannerMatchesTenant(due, { plan: 'pro', state: 'active' })).toBe(false);
    expect(bannerMatchesTenant(due, { plan: 'starter', state: 'past_due' })).toBe(false);
    expect(
      bannerMatchesTenant(
        { plans: [], statuses: ['cancelled'] },
        { plan: null, state: 'cancelled' },
      ),
    ).toBe(true);
  });
});

describe('bannerAudienceCovers', () => {
  it('un banner para todos cubre uno de un plan; uno de un plan no cubre a todos', () => {
    expect(
      bannerAudienceCovers({ plans: [], statuses: [] }, { plans: ['pro'], statuses: [] }),
    ).toBe(true);
    expect(
      bannerAudienceCovers({ plans: ['pro'], statuses: [] }, { plans: [], statuses: [] }),
    ).toBe(false);
    // Sin estados no incluye a los dados de baja.
    expect(
      bannerAudienceCovers({ plans: [], statuses: [] }, { plans: [], statuses: ['cancelled'] }),
    ).toBe(false);
  });
});

describe('bannerContentChanged', () => {
  const base = { message: 'Hola', level: 'info', linkUrl: null, linkLabel: null };
  it('solo el texto, el nivel o el enlace cuentan como cambio', () => {
    expect(bannerContentChanged(base, { ...base, message: 'Hola ' })).toBe(false);
    expect(bannerContentChanged(base, { ...base, message: 'Adiós' })).toBe(true);
    expect(bannerContentChanged(base, { ...base, level: 'critical' })).toBe(true);
    expect(bannerContentChanged(base, { ...base, linkUrl: '/x' })).toBe(true);
    // El texto del enlace sin enlace no se usa.
    expect(bannerContentChanged(base, { ...base, linkLabel: 'Ver' })).toBe(false);
  });
});

describe('UpsertPlatformBannerSchema', () => {
  it('compara las fechas como instantes, no como texto', () => {
    // 10:00+02:00 = 08:00Z, anterior a 09:00Z: válido aunque el texto no lo parezca.
    const ok = UpsertPlatformBannerSchema.safeParse({
      message: 'Aviso de prueba',
      startsAt: '2026-12-05T10:00:00+02:00',
      endsAt: '2026-12-05T09:00:00Z',
    });
    expect(ok.success).toBe(true);
    const bad = UpsertPlatformBannerSchema.safeParse({
      message: 'Aviso de prueba',
      startsAt: '2026-12-05T08:00:00Z',
      endsAt: '2026-12-05T09:00:00+02:00',
    });
    expect(bad.success).toBe(false);
  });

  it('admite las situaciones nuevas y rechaza las desconocidas', () => {
    expect(
      UpsertPlatformBannerSchema.safeParse({ message: 'Hola hola', statuses: ['past_due'] })
        .success,
    ).toBe(true);
    expect(
      UpsertPlatformBannerSchema.safeParse({ message: 'Hola hola', statuses: ['otro'] }).success,
    ).toBe(false);
  });
});

describe('serviceStatusBanner', () => {
  it('una incidencia es crítica, no se cierra y llega a todas las situaciones', () => {
    const b = serviceStatusBanner('incident', '  Los cobros con tarjeta fallan.  ');
    expect(b.message).toBe('Incidencia: Los cobros con tarjeta fallan.');
    expect(b.level).toBe('critical');
    expect(b.dismissible).toBe(false);
    expect(b.linkUrl).toBe('/support');
    expect(b.plans).toEqual([]);
    expect([...b.statuses].sort()).toEqual([...PLATFORM_BANNER_AUDIENCE_STATES].sort());
    expect(b.priority).toBe(100);
  });

  it('el funcionamiento degradado es un aviso que se puede cerrar', () => {
    const b = serviceStatusBanner('degraded', null);
    expect(b.level).toBe('warning');
    expect(b.dismissible).toBe(true);
    expect(b.message).toBe('Funcionamiento degradado. Estamos en ello.');
  });

  it('recorta un texto largo a 500 caracteres', () => {
    const b = serviceStatusBanner('incident', 'x'.repeat(500));
    expect(b.message.length).toBe(500);
    expect(b.message.endsWith('…')).toBe(true);
  });
});

describe('bannerReachByState', () => {
  const tenants = [
    { plan: 'pro', state: 'active' as const },
    { plan: 'pro', state: 'past_due' as const },
    { plan: 'starter', state: 'trial' as const },
    { plan: 'pro', state: 'cancelled' as const },
    { plan: 'pro', state: 'active' as const, demo: true },
  ];

  it('cuenta por situación, sin la baja por defecto y con la demo aparte', () => {
    const r = bannerReachByState({ plans: [], statuses: [] }, tenants);
    expect(r.tenants).toBe(3);
    expect(r.byState.active).toBe(1);
    expect(r.byState.past_due).toBe(1);
    expect(r.byState.trial).toBe(1);
    expect(r.byState.cancelled).toBe(0);
    expect(r.demoExcluded).toBe(1);
  });

  it('filtra por plan y situación', () => {
    const r = bannerReachByState({ plans: ['pro'], statuses: ['active', 'cancelled'] }, tenants);
    expect(r.tenants).toBe(2);
    expect(r.byState.cancelled).toBe(1);
    expect(r.demoExcluded).toBe(1);
  });
});
