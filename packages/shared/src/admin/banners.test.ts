import { describe, expect, it } from 'vitest';

import {
  bannerAudienceCovers,
  bannerContentChanged,
  bannerMatchesTenant,
  comparePlatformBanners,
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
