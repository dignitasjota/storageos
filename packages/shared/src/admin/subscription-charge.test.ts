import { describe, expect, it } from 'vitest';

import {
  chargeCycleFor,
  computeChargeSeries,
  computeSubscriptionCharge,
  couponDurationMonths,
  monthlyNetOf,
  planSupportsYearly,
  type ChargePricing,
  type SubscriptionChargeInput,
} from './subscription-charge';

const INC: ChargePricing = { includeVat: true, taxRate: 21 };
const PLUS: ChargePricing = { includeVat: false, taxRate: 21 };
const STARTER = { name: 'Starter', priceMonthly: 79, priceYearly: 790 };
const BASIC = { name: 'Basic', priceMonthly: 19, priceYearly: 0, includedUnits: 19 };

function input(over: Partial<SubscriptionChargeInput> = {}): SubscriptionChargeInput {
  return { plan: STARTER, cycle: 'monthly', pricing: INC, ...over };
}

describe('ciclo (decisión 8)', () => {
  it('sin precio anual o con cuota por trastero no hay anual', () => {
    expect(planSupportsYearly(STARTER)).toBe(true);
    expect(planSupportsYearly({ priceYearly: 0 })).toBe(false);
    expect(planSupportsYearly(BASIC)).toBe(false);
    expect(chargeCycleFor({ priceYearly: 0 }, 'yearly')).toBe('monthly');
    expect(chargeCycleFor(STARTER, 'yearly')).toBe('yearly');
  });

  it('un anual pedido en un plan sin anual se cobra mensual (no a 0)', () => {
    const c = computeSubscriptionCharge(
      input({ plan: { ...STARTER, priceYearly: 0 }, cycle: 'yearly' }),
    );
    expect(c.cycle).toBe('monthly');
    expect(c.total).toBe(79);
  });
});

describe('cuota sin cupón', () => {
  it('plan, trasteros de más y extras; anual multiplica los extras por 12', () => {
    const m = computeSubscriptionCharge(
      input({ addons: [{ name: 'IA', unitPrice: 12, quantity: 1 }] }),
    );
    expect(m.total).toBe(91);
    const y = computeSubscriptionCharge(
      input({ cycle: 'yearly', addons: [{ name: 'IA', unitPrice: 12, quantity: 1 }] }),
    );
    expect(y.periodMonths).toBe(12);
    expect(y.total).toBe(790 + 144);
    const b = computeSubscriptionCharge({
      plan: BASIC,
      cycle: 'monthly',
      pricing: INC,
      extraUnits: { quantity: 11, unitPrice: 1 },
    });
    expect(b.total).toBe(30);
  });

  it('+IVA: cada línea con su IVA; base e IVA cuadran', () => {
    const c = computeSubscriptionCharge(input({ pricing: PLUS }));
    expect(c.total).toBe(95.59);
    expect(c.base).toBe(79);
    expect(c.vat).toBe(16.59);
  });
});

describe('cupón de porcentaje (decisión 1)', () => {
  const pct = (v: number, monthsLeft: number | null = null) => ({
    code: 'P',
    discountType: 'percentage' as const,
    discountValue: v,
    monthsLeft,
  });

  it('descuenta el plan y los trasteros de más, nunca los extras', () => {
    const c = computeSubscriptionCharge({
      plan: BASIC,
      cycle: 'monthly',
      pricing: INC,
      extraUnits: { quantity: 11, unitPrice: 1 },
      addons: [{ name: 'IA', unitPrice: 12, quantity: 1 }],
      coupon: pct(50),
    });
    expect(c.couponBase).toBe(30);
    expect(c.discount).toBe(15);
    expect(c.total).toBe(27);
  });

  it('con IVA incluido sobre el importe con IVA; con +IVA sobre la base', () => {
    expect(computeSubscriptionCharge(input({ coupon: pct(10) })).total).toBe(71.1);
    const plus = computeSubscriptionCharge(input({ pricing: PLUS, coupon: pct(10) }));
    expect(plus.discountNet).toBe(7.9);
    expect(plus.discount).toBe(9.56);
    expect(plus.total).toBe(86.03);
    expect(plus.base).toBe(71.1);
  });

  it('100 % deja la cuota del plan a 0', () => {
    expect(computeSubscriptionCharge(input({ coupon: pct(100) })).total).toBe(0);
  });

  it('sin meses le queda no descuenta', () => {
    const c = computeSubscriptionCharge(input({ coupon: pct(50, 0) }));
    expect(c.discount).toBe(0);
    expect(c.couponLine).toBeNull();
  });
});

describe('cupón fijo (decisión 1)', () => {
  const fix = (v: number, monthsLeft: number | null = null) => ({
    code: 'F',
    discountType: 'fixed' as const,
    discountValue: v,
    monthsLeft,
  });

  it('importe por mes con tope en la cuota del plan', () => {
    expect(computeSubscriptionCharge(input({ coupon: fix(10) })).total).toBe(69);
    const capped = computeSubscriptionCharge(
      input({ coupon: fix(100), addons: [{ name: 'IA', unitPrice: 12, quantity: 1 }] }),
    );
    expect(capped.discount).toBe(79);
    expect(capped.total).toBe(12);
  });

  it('+IVA: el fijo es base; después el IVA', () => {
    const c = computeSubscriptionCharge(input({ pricing: PLUS, coupon: fix(20) }));
    expect(c.discountNet).toBe(20);
    expect(c.discount).toBe(24.2);
    expect(c.total).toBe(71.39);
  });

  it('tres meses de un fijo de 10 €: 10 € en cada uno (M1)', () => {
    const s = computeChargeSeries(input({ coupon: fix(10, 3) }), 3);
    expect(s.discount).toBe(30);
    expect(s.total).toBe(207);
    expect(s.couponMonthsUsed).toBe(3);
  });
});

describe('primeras N cuotas en anual (decisión 2)', () => {
  it('50 % durante 3 meses en un anual: 3/12 de la anualidad, una vez', () => {
    const c = computeSubscriptionCharge(
      input({
        cycle: 'yearly',
        coupon: { code: 'X', discountType: 'percentage', discountValue: 50, monthsLeft: 3 },
      }),
    );
    expect(c.discount).toBe(98.75);
    expect(c.total).toBe(691.25);
    expect(c.couponMonthsUsed).toBe(3);
    const s = computeChargeSeries(
      input({
        cycle: 'yearly',
        coupon: { code: 'X', discountType: 'percentage', discountValue: 50, monthsLeft: 3 },
      }),
      2,
    );
    expect(s.periods[1]!.discount).toBe(0);
  });

  it('un fijo de 10 € durante 3 meses en un anual: 30 €', () => {
    const c = computeSubscriptionCharge(
      input({
        cycle: 'yearly',
        coupon: { code: 'X', discountType: 'fixed', discountValue: 10, monthsLeft: 3 },
      }),
    );
    expect(c.discount).toBe(30);
  });

  it('para siempre en anual: el % de toda la anualidad; el fijo, 12 meses', () => {
    expect(
      computeSubscriptionCharge(
        input({
          cycle: 'yearly',
          coupon: { code: 'X', discountType: 'percentage', discountValue: 10, monthsLeft: null },
        }),
      ).discount,
    ).toBe(79);
    expect(
      computeSubscriptionCharge(
        input({
          cycle: 'yearly',
          coupon: { code: 'X', discountType: 'fixed', discountValue: 5, monthsLeft: null },
        }),
      ).discount,
    ).toBe(60);
  });
});

describe('serie de cuotas mensuales', () => {
  it('el cupón de 3 meses en 5 cuotas: 3 con descuento', () => {
    const s = computeChargeSeries(
      input({
        coupon: { code: 'X', discountType: 'percentage', discountValue: 20, monthsLeft: 3 },
      }),
      5,
    );
    expect(s.periods.map((p) => p.total)).toEqual([63.2, 63.2, 63.2, 79, 79]);
    expect(s.total).toBe(347.6);
  });
});

describe('duración del cupón por tenant', () => {
  it('N cuotas, un solo uso = un mes, si no para siempre', () => {
    expect(couponDurationMonths({ durationMonths: 3, oncePerTenant: true })).toBe(3);
    expect(couponDurationMonths({ durationMonths: null, oncePerTenant: true })).toBe(1);
    expect(couponDurationMonths({ durationMonths: null, oncePerTenant: false })).toBeNull();
  });
});

describe('MRR de una cuota', () => {
  it('anual entre 12, sin IVA y con el cupón solo en el plan', () => {
    const c = computeSubscriptionCharge(
      input({
        cycle: 'yearly',
        addons: [{ name: 'IA', unitPrice: 12.1, quantity: 1 }],
        coupon: { code: 'X', discountType: 'percentage', discountValue: 10, monthsLeft: null },
      }),
    );
    const m = monthlyNetOf(c);
    expect(m.addons).toBe(10);
    expect(m.plan).toBe(48.97);
  });
});
