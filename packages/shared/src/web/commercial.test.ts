import { describe, expect, it } from 'vitest';

import { DEFAULT_SAAS_ADDONS } from '../admin/default-addons';

import { commercialExtras, joinSpanish, localsLimitSentence, planLimitsLine } from './commercial';

describe('commercialExtras', () => {
  it('no lista los complementos internos de la plataforma', () => {
    const slugs = commercialExtras().map((e) => e.slug);
    expect(slugs).not.toContain('addon-extra-units');
    // El segundo usuario de Basic sí es un complemento vendible.
    expect(slugs).toContain('addon-basic-user');
    expect(slugs.length).toBe(DEFAULT_SAAS_ADDONS.filter((a) => !a.isSystem).length);
  });

  it('toma nombre y precio del catálogo, sin reescribirlos', () => {
    const sepa = commercialExtras().find((e) => e.slug === 'addon-sepa');
    expect(sepa).toMatchObject({ name: 'Domiciliación SEPA / GoCardless', priceMonthly: 9 });
  });

  it('marca los que solo van con un plan', () => {
    const userAddon = DEFAULT_SAAS_ADDONS.find((a) => a.slug === 'addon-basic-user');
    expect(userAddon?.planSlugs).toEqual(['basic']);
    const web = commercialExtras([
      {
        slug: 'x',
        name: 'X',
        description: '',
        priceMonthly: 5,
        feature: null,
        planSlugs: ['basic'],
      },
      { slug: 'y', name: 'Y', description: '', priceMonthly: 6, feature: null },
    ]);
    expect(web.map((e) => e.planSlugs)).toEqual([['basic'], null]);
  });
});

describe('localsLimitSentence', () => {
  it('refleja los límites reales de los planes (Basic 1, Starter 3, Pro y Administrador sin límite)', () => {
    expect(
      localsLimitSentence([
        { name: 'Basic', maxFacilities: 1 },
        { name: 'Starter', maxFacilities: 3 },
        { name: 'Pro', maxFacilities: null },
        { name: 'Administrador', maxFacilities: null },
      ]),
    ).toBe(
      'Basic incluye 1 local, Starter llega a 3 locales y Pro y Administrador no tienen límite de locales.',
    );
  });

  it('sin planes no dice nada', () => {
    expect(localsLimitSentence([])).toBe('');
  });
});

describe('joinSpanish', () => {
  it('une con comas y «y» final', () => {
    expect(joinSpanish(['a'])).toBe('a');
    expect(joinSpanish(['a', 'b'])).toBe('a y b');
    expect(joinSpanish(['a', 'b', 'c'])).toBe('a, b y c');
  });
});

describe('planLimitsLine', () => {
  it('escribe los límites del catálogo', () => {
    expect(planLimitsLine({ maxUnits: 50, maxFacilities: 1, maxUsers: 1 })).toBe(
      'Hasta 50 trasteros · 1 local · 1 usuario',
    );
    expect(planLimitsLine({ maxUnits: 200, maxFacilities: 3, maxUsers: 10 })).toBe(
      'Hasta 200 trasteros · 3 locales · 10 usuarios',
    );
    expect(planLimitsLine({ maxUnits: 1000, maxFacilities: null, maxUsers: null })).toBe(
      'Hasta 1.000 trasteros · locales y usuarios sin límite',
    );
    expect(planLimitsLine({ maxUnits: null, maxFacilities: 5, maxUsers: null })).toBe(
      'Trasteros sin límite · 5 locales · usuarios sin límite',
    );
  });
});
