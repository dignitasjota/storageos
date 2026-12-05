import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SEPA_MANDATE_BANDS,
  groupThousands,
  parseSepaMandateBands,
  sameSepaMandateBands,
  SepaMandateBandsSchema,
  sepaMandateTier,
  sepaPlanFeatureLine,
  sepaProIsBetter,
  sepaTierGroupFor,
  sepaTierNoticeKey,
  sepaTierSummary,
  sepaTiersNote,
} from './sepa-mandate-tiers';
import { computeSubscriptionCharge } from './subscription-charge';

const B = DEFAULT_SEPA_MANDATE_BANDS;

describe('sepaMandateTier: planes con el extra (Basic, Starter)', () => {
  it.each([
    [0, 0, 0, false],
    [150, 0, 0, false],
    [151, 1, 6, false],
    [200, 1, 6, false],
    [201, 1, 6, true],
    [5000, 1, 6, true],
  ])('%i domiciliaciones → tramo %i, +%i €, por encima: %s', (count, index, amount, over) => {
    const t = sepaMandateTier(count, B, 'addon');
    expect(t.index).toBe(index);
    expect(t.amount).toBe(amount);
    expect(t.over).toBe(over);
  });

  it('dice desde cuándo cambia y el suplemento siguiente', () => {
    const t = sepaMandateTier(140, B, 'addon');
    expect(t).toMatchObject({ from: 0, upTo: 150, nextFrom: 151, nextAmount: 6, warnAt: 135 });
    expect(t.nearLimit).toBe(true);
    expect(sepaMandateTier(134, B, 'addon').nearLimit).toBe(false);
    const last = sepaMandateTier(180, B, 'addon');
    expect(last).toMatchObject({ from: 151, upTo: 200, nextFrom: 201, nextAmount: null });
    expect(last.lastBand).toBe(true);
    expect(sepaMandateTier(201, B, 'addon').nextFrom).toBeNull();
  });
});

describe('sepaMandateTier: planes con SEPA incluida (Pro, Administrador)', () => {
  it.each([
    [500, 0, 0, false],
    [501, 1, 15, false],
    [1000, 1, 15, false],
    [1001, 2, 25, false],
    [1500, 2, 25, false],
    [1501, 2, 25, true],
  ])('%i → tramo %i, +%i €, por encima: %s', (count, index, amount, over) => {
    const t = sepaMandateTier(count, B, 'included');
    expect(t.index).toBe(index);
    expect(t.amount).toBe(amount);
    expect(t.over).toBe(over);
  });

  it('avisa al 90 % de cada tramo, una clave por tramo', () => {
    expect(sepaTierNoticeKey(sepaMandateTier(449, B, 'included'))).toBeNull();
    expect(sepaTierNoticeKey(sepaMandateTier(450, B, 'included'))).toBe('included:500');
    expect(sepaTierNoticeKey(sepaMandateTier(900, B, 'included'))).toBe('included:1000');
    expect(sepaTierNoticeKey(sepaMandateTier(1350, B, 'included'))).toBe('included:1500');
    expect(sepaTierNoticeKey(sepaMandateTier(1501, B, 'included'))).toBe('included:over');
    expect(sepaTierNoticeKey(sepaMandateTier(135, B, 'addon'))).toBe('addon:150');
    expect(sepaTierNoticeKey(sepaMandateTier(180, B, 'addon'))).toBe('addon:200');
    expect(sepaTierNoticeKey(sepaMandateTier(201, B, 'addon'))).toBe('addon:over');
  });
});

describe('textos', () => {
  it('la nota de Basic y Starter dice los totales del extra', () => {
    expect(sepaTiersNote({ group: 'addon', bands: B, sepaPrice: 9 })).toBe(
      '* Domiciliación SEPA: 9 €/mes hasta 150 clientes domiciliados; 15 €/mes de 151 a 200. No cobramos nada por remesa ni por recibo.',
    );
  });

  it('la nota de Pro y Administrador dice lo incluido y los suplementos', () => {
    expect(sepaTiersNote({ group: 'included', bands: B, sepaPrice: 9 })).toBe(
      '* Domiciliación SEPA incluida hasta 500 clientes domiciliados; +15 €/mes de 501 a 1.000; +25 €/mes de 1.001 a 1.500; más, a medida. No cobramos nada por remesa ni por recibo.',
    );
  });

  it('la línea de la tarjeta y el resumen de una línea', () => {
    expect(sepaPlanFeatureLine('addon', B)).toBe('Domiciliación SEPA como extra*');
    expect(sepaPlanFeatureLine('included', B)).toBe(
      'Domiciliación SEPA incluida hasta 500 clientes domiciliados*',
    );
    expect(sepaTierSummary(sepaMandateTier(42, B, 'addon'))).toBe(
      '42 clientes domiciliados · tramo hasta 150 · próximo cambio a partir de 151',
    );
    expect(sepaTierSummary(sepaMandateTier(1200, B, 'included'))).toBe(
      '1.200 clientes domiciliados · tramo de 1.001 a 1.500 · próximo cambio a partir de 1.501',
    );
    expect(sepaTierSummary(sepaMandateTier(1, B, 'addon'))).toContain('1 cliente domiciliado ·');
  });

  it('miles siempre con punto', () => {
    expect(groupThousands(1000)).toBe('1.000');
    expect(groupThousands(150)).toBe('150');
    expect(groupThousands(1500000)).toBe('1.500.000');
  });

  it('grupo según las funciones del plan', () => {
    expect(sepaTierGroupFor(['sepa', 'ai_assistant'])).toBe('included');
    expect(sepaTierGroupFor(['access_control'])).toBe('addon');
  });

  it('el Pro le sale mejor si cuesta menos o casi lo mismo', () => {
    expect(sepaProIsBetter(150, 149)).toBe(true);
    expect(sepaProIsBetter(140, 149)).toBe(true);
    expect(sepaProIsBetter(100, 149)).toBe(false);
  });
});

describe('tramos guardados', () => {
  it('rechaza tramos que no avanzan y vuelve a los de serie si no valen', () => {
    expect(
      SepaMandateBandsSchema.safeParse({
        addonPlans: [
          { upTo: 200, amount: 0 },
          { upTo: 150, amount: 6 },
        ],
        includedPlans: B.includedPlans,
      }).success,
    ).toBe(false);
    expect(parseSepaMandateBands(null)).toEqual(B);
    expect(sameSepaMandateBands(parseSepaMandateBands(JSON.parse(JSON.stringify(B))), B)).toBe(
      true,
    );
  });
});

describe('cálculo único con el tramo de domiciliaciones', () => {
  const pricing = { includeVat: false, taxRate: 21 };

  it('el tramo va como un extra más y el cupón no lo descuenta', () => {
    const tier = sepaMandateTier(180, B, 'addon');
    const c = computeSubscriptionCharge({
      plan: { name: 'Starter', priceMonthly: 79, priceYearly: 790 },
      cycle: 'monthly',
      addons: [
        { name: 'Domiciliación SEPA', unitPrice: 9, quantity: 1 },
        { name: 'Domiciliaciones adicionales', unitPrice: tier.amount, quantity: 1 },
      ],
      coupon: { code: 'MITAD', discountType: 'percentage', discountValue: 50, monthsLeft: null },
      pricing,
    });
    // 79 + 9 + 6 = 94 € + IVA; el cupón solo sobre el plan (39,50 € + IVA).
    expect(c.gross).toBe(113.74);
    expect(c.discount).toBe(47.8);
    expect(c.total).toBe(65.94);
  });

  it('en anual el suplemento cuenta los 12 meses', () => {
    const tier = sepaMandateTier(700, B, 'included');
    const c = computeSubscriptionCharge({
      plan: { name: 'Pro', priceMonthly: 149, priceYearly: 1490 },
      cycle: 'yearly',
      addons: [{ name: 'Domiciliaciones adicionales', unitPrice: tier.amount, quantity: 1 }],
      pricing: { includeVat: true, taxRate: 21 },
    });
    expect(c.lines.map((l) => l.amount)).toEqual([1490, 180]);
    expect(c.total).toBe(1670);
  });
});
