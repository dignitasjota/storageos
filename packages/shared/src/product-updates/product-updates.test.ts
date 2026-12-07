import { describe, expect, it } from 'vitest';

import {
  isProductUpdatesDigestMonth,
  planProductUpdatePublication,
  productUpdateCategoryFromSlug,
  productUpdateExcerpt,
  productUpdateHref,
  productUpdatesDigestSkipReason,
  productUpdateTargets,
  productUpdateWentLive,
  RequestProductUpdateImageUploadSchema,
} from './index';

describe('productUpdateTargets', () => {
  it('sin destinatarios le toca a todos', () => {
    expect(productUpdateTargets({ targetPlans: [], targetRoles: [] }, null, 'staff')).toBe(true);
  });

  it('filtra por plan y por rol a la vez', () => {
    const u = { targetPlans: ['pro'], targetRoles: ['owner', 'manager'] };
    expect(productUpdateTargets(u, 'pro', 'owner')).toBe(true);
    expect(productUpdateTargets(u, 'starter', 'owner')).toBe(false);
    expect(productUpdateTargets(u, 'pro', 'staff')).toBe(false);
    expect(productUpdateTargets(u, null, 'owner')).toBe(false);
  });
});

describe('productUpdateCategoryFromSlug', () => {
  it('traduce el tipo de la dirección', () => {
    expect(productUpdateCategoryFromSlug('mejora')).toBe('improvement');
    expect(productUpdateCategoryFromSlug('correccion')).toBe('fix');
    expect(productUpdateCategoryFromSlug('otra')).toBeNull();
    expect(productUpdateCategoryFromSlug(null)).toBeNull();
  });
});

describe('planProductUpdatePublication', () => {
  const now = new Date('2026-12-05T13:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  const later = (min: number) => new Date(now.getTime() + min * 60_000);

  it('una nueva sin fecha sale ahora', () => {
    expect(planProductUpdatePublication({ published: true, publishAt: null, now })).toEqual({
      ok: true,
      publishedAt: now,
      firstPublishedAt: now,
    });
  });

  it('programar en el futuro guarda esa fecha', () => {
    const r = planProductUpdatePublication({ published: true, publishAt: later(60), now });
    expect(r).toEqual({ ok: true, publishedAt: later(60), firstPublishedAt: later(60) });
  });

  it('una fecha pasada se rechaza (salvo unos segundos de retraso, que cuentan como ahora)', () => {
    const r = planProductUpdatePublication({ published: true, publishAt: ago(240), now });
    expect(r).toMatchObject({ ok: false, code: 'publish_at_in_past' });
    expect(planProductUpdatePublication({ published: true, publishAt: ago(1), now })).toEqual({
      ok: true,
      publishedAt: now,
      firstPublishedAt: now,
    });
  });

  it('programada → borrador → publicada más tarde: sale con la fecha de ese momento', () => {
    // Programada para hace 2 días, pero se pasó a borrador antes de salir.
    const unpublished = planProductUpdatePublication({
      published: false,
      publishAt: null,
      now: ago(3 * 24 * 60),
      current: { publishedAt: ago(2 * 24 * 60), firstPublishedAt: ago(2 * 24 * 60) },
    });
    expect(unpublished).toEqual({ ok: true, publishedAt: null, firstPublishedAt: null });
    // Hoy se publica: fecha de ahora, no la programada.
    const republished = planProductUpdatePublication({
      published: true,
      publishAt: null,
      now,
      current: { publishedAt: null, firstPublishedAt: null },
    });
    expect(republished).toEqual({ ok: true, publishedAt: now, firstPublishedAt: now });
  });

  it('despublicar una que ya salió conserva su fecha y volver a publicarla también', () => {
    const current = { publishedAt: ago(600), firstPublishedAt: ago(600) };
    expect(
      planProductUpdatePublication({ published: false, publishAt: null, now, current }),
    ).toEqual({ ok: true, publishedAt: null, firstPublishedAt: ago(600) });
    expect(
      planProductUpdatePublication({
        published: true,
        publishAt: null,
        now,
        current: { publishedAt: null, firstPublishedAt: ago(600) },
      }),
    ).toEqual({ ok: true, publishedAt: ago(600), firstPublishedAt: ago(600) });
  });

  it('una que ya salió no se puede programar (antes se publicaba en el acto)', () => {
    const r = planProductUpdatePublication({
      published: true,
      publishAt: later(7 * 24 * 60),
      now,
      current: { publishedAt: null, firstPublishedAt: ago(600) },
    });
    expect(r).toMatchObject({ ok: false, code: 'already_published' });
  });

  it('una programada que aún no ha salido se puede reprogramar', () => {
    const r = planProductUpdatePublication({
      published: true,
      publishAt: later(120),
      now,
      current: { publishedAt: later(60), firstPublishedAt: later(60) },
    });
    expect(r).toEqual({ ok: true, publishedAt: later(120), firstPublishedAt: later(120) });
  });

  it('productUpdateWentLive', () => {
    expect(productUpdateWentLive({ publishedAt: later(5), firstPublishedAt: later(5) }, now)).toBe(
      false,
    );
    expect(productUpdateWentLive({ publishedAt: null, firstPublishedAt: ago(5) }, now)).toBe(true);
    expect(productUpdateWentLive({ publishedAt: null, firstPublishedAt: null }, now)).toBe(false);
  });
});

describe('productUpdateExcerpt', () => {
  it('quita imágenes, tablas, citas, énfasis y botones', () => {
    const md = [
      '![Captura del panel](https://x.test/a.png) Ahora puedes _programar_ y **destacar**.',
      '',
      '| Plan | Incluido |',
      '| --- | --- |',
      '| Pro | Sí |',
      '',
      '> Recuerda revisar los `ajustes`.',
      '- Uno',
      '[[boton: Probar | /settings/web]]',
      'Más en [la guía](https://x.test/guia).',
    ].join('\n');
    expect(productUpdateExcerpt(md, 500)).toBe(
      'Ahora puedes programar y destacar. Plan · Incluido Pro · Sí Recuerda revisar los ajustes. Uno Probar Más en la guía.',
    );
  });

  it('no toca guiones bajos dentro de palabras y recorta con puntos suspensivos', () => {
    expect(productUpdateExcerpt('El campo mi_valor_raro sigue igual')).toBe(
      'El campo mi_valor_raro sigue igual',
    );
    expect(productUpdateExcerpt('a'.repeat(300), 10)).toBe(`${'a'.repeat(9)}…`);
  });
});

describe('RequestProductUpdateImageUploadSchema', () => {
  it('admite capturas de hasta 5 MB (el logo se quedaba en 1 MB)', () => {
    expect(
      RequestProductUpdateImageUploadSchema.safeParse({
        mimeType: 'image/png',
        sizeBytes: 1_500_000,
      }).success,
    ).toBe(true);
    expect(
      RequestProductUpdateImageUploadSchema.safeParse({
        mimeType: 'image/png',
        sizeBytes: 6 * 1024 * 1024,
      }).success,
    ).toBe(false);
    expect(
      RequestProductUpdateImageUploadSchema.safeParse({ mimeType: 'image/svg+xml', sizeBytes: 10 })
        .success,
    ).toBe(false);
  });
});

describe('productUpdatesDigestSkipReason', () => {
  const base = {
    alreadySent: false,
    optedOut: false,
    noticeOn: true,
    tenantOn: true,
    updatesForThem: 2,
    blocked: false,
    duplicate: false,
  };

  it('lo recibe si nada lo impide', () => {
    expect(productUpdatesDigestSkipReason(base)).toBeNull();
  });

  it('el primer motivo que falla es el que cuenta', () => {
    expect(productUpdatesDigestSkipReason({ ...base, alreadySent: true, optedOut: true })).toBe(
      'already_sent',
    );
    expect(productUpdatesDigestSkipReason({ ...base, optedOut: true, blocked: true })).toBe(
      'opted_out',
    );
    expect(productUpdatesDigestSkipReason({ ...base, noticeOn: false })).toBe('notice_off');
    expect(productUpdatesDigestSkipReason({ ...base, tenantOn: false })).toBe('tenant_off');
    expect(productUpdatesDigestSkipReason({ ...base, updatesForThem: 0, blocked: true })).toBe(
      'nothing_for_them',
    );
    expect(productUpdatesDigestSkipReason({ ...base, blocked: true, duplicate: true })).toBe(
      'blocked',
    );
    expect(productUpdatesDigestSkipReason({ ...base, duplicate: true })).toBe('duplicate');
  });
});

describe('isProductUpdatesDigestMonth', () => {
  it('acepta AAAA-MM reales', () => {
    expect(isProductUpdatesDigestMonth('2026-11')).toBe(true);
    expect(isProductUpdatesDigestMonth('2026-13')).toBe(false);
    expect(isProductUpdatesDigestMonth('2026-00')).toBe(false);
    expect(isProductUpdatesDigestMonth('1999-01')).toBe(false);
    expect(isProductUpdatesDigestMonth('2026-1')).toBe(false);
  });
});

describe('productUpdateHref', () => {
  it('enlaza a la novedad, con el origen del correo si se pide', () => {
    expect(productUpdateHref('abc')).toBe('/updates?n=abc');
    expect(productUpdateHref('abc', 'correo')).toBe('/updates?n=abc&from=correo');
  });
});
