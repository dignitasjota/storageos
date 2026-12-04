import { describe, expect, it } from 'vitest';

import {
  applicationFeeEffectivePct,
  couponOutcome,
  couponRedemptionSourceLabel,
  couponStatusOf,
  duplicateCouponCode,
  filterCoupons,
  quoteOfferCatalogChanges,
  quoteOfferInvalidLabel,
  quoteOfferInvalidReason,
  saasPaymentViaLabel,
} from './coupon-tools';

const NOW = new Date('2026-12-04T12:00:00Z');

function coupon(over: Partial<Parameters<typeof couponStatusOf>[0]> = {}) {
  return {
    isActive: true,
    validFrom: null,
    validUntil: null,
    maxUses: null,
    usedCount: 0,
    ...over,
  };
}

describe('couponStatusOf', () => {
  it('activo sin condiciones', () => {
    expect(couponStatusOf(coupon(), NOW)).toBe('active');
  });
  it('inactivo manda sobre caducado y agotado', () => {
    expect(
      couponStatusOf(
        coupon({ isActive: false, validUntil: '2026-01-01T00:00:00Z', maxUses: 1, usedCount: 1 }),
        NOW,
      ),
    ).toBe('inactive');
  });
  it('caducado, agotado y aún no vale', () => {
    expect(couponStatusOf(coupon({ validUntil: '2026-12-01T00:00:00Z' }), NOW)).toBe('expired');
    expect(couponStatusOf(coupon({ maxUses: 2, usedCount: 2 }), NOW)).toBe('exhausted');
    expect(couponStatusOf(coupon({ validFrom: '2027-01-01T00:00:00Z' }), NOW)).toBe('scheduled');
  });
});

describe('filterCoupons', () => {
  const list = [
    {
      ...coupon(),
      code: 'VERANO20',
      discountType: 'percentage',
      salesAllowed: true,
      assignedTenants: 2,
    },
    {
      ...coupon({ isActive: false }),
      code: 'INVIERNO',
      discountType: 'fixed',
      salesAllowed: false,
      assignedTenants: 0,
    },
    {
      ...coupon({ maxUses: 1, usedCount: 1 }),
      code: 'UNO',
      discountType: 'fixed',
      salesAllowed: false,
      assignedTenants: 1,
    },
  ];
  it('busca en el código sin distinguir mayúsculas ni espacios', () => {
    expect(filterCoupons(list, { search: 'ver ano' }, NOW).map((c) => c.code)).toEqual([
      'VERANO20',
    ]);
  });
  it('filtra por estado, tipo, comerciales y asignados', () => {
    expect(filterCoupons(list, { status: 'exhausted' }, NOW).map((c) => c.code)).toEqual(['UNO']);
    expect(filterCoupons(list, { type: 'fixed' }, NOW)).toHaveLength(2);
    expect(filterCoupons(list, { salesOnly: true }, NOW)).toHaveLength(1);
    expect(filterCoupons(list, { assignedOnly: true }, NOW)).toHaveLength(2);
    expect(filterCoupons(list, { status: 'all', type: 'all' }, NOW)).toHaveLength(3);
  });
});

describe('duplicateCouponCode', () => {
  it('añade -2 o el primero libre', () => {
    expect(duplicateCouponCode('VERANO', [])).toBe('VERANO-2');
    expect(duplicateCouponCode('VERANO', ['verano-2', 'VERANO-3'])).toBe('VERANO-4');
  });
  it('duplicar una copia no encadena sufijos', () => {
    expect(duplicateCouponCode('VERANO-2', ['VERANO-2'])).toBe('VERANO-3');
  });
  it('no pasa de 60 caracteres', () => {
    const long = 'A'.repeat(60);
    expect(duplicateCouponCode(long, []).length).toBeLessThanOrEqual(60);
  });
});

describe('etiquetas', () => {
  it('origen del canje y vía del cobro', () => {
    expect(couponRedemptionSourceLabel('self')).toMatch(/Suscripción/);
    expect(couponRedemptionSourceLabel('raro')).toBe('Canjeado');
    expect(saasPaymentViaLabel('sepa')).toBe('Domiciliación SEPA');
    expect(saasPaymentViaLabel('coupon')).toMatch(/0 €/);
    expect(saasPaymentViaLabel('xyz')).toBe('xyz');
  });
  it('motivo de una propuesta que ya no vale', () => {
    expect(quoteOfferInvalidLabel('coupon_expired')).toMatch(/caducado/);
    expect(quoteOfferInvalidLabel(null)).toBeNull();
  });
});

describe('couponOutcome', () => {
  it('captados, acabados y los que siguen pagando', () => {
    const r = couponOutcome([
      { captured: true, ended: true, paying: true },
      { captured: true, ended: true, paying: false },
      { captured: false, ended: false, paying: true },
    ]);
    expect(r).toEqual({ tenants: 3, captured: 2, ended: 2, stillPaying: 1, retentionPct: 50 });
  });
  it('sin acabados no hay porcentaje', () => {
    expect(
      couponOutcome([{ captured: false, ended: false, paying: true }]).retentionPct,
    ).toBeNull();
  });
});

describe('quoteOfferInvalidReason', () => {
  const base = {
    plan: { id: 'p1', isActive: true },
    tenantPlanId: null,
    couponCode: 'C',
    coupon: {
      id: 'c',
      isActive: true,
      validUntil: null,
      maxUses: null,
      usedCount: 0,
      planIds: [],
      oncePerTenant: false,
    },
    couponAssigned: false,
    couponRedeemed: false,
    now: NOW,
  };
  it('vale', () => {
    expect(quoteOfferInvalidReason(base)).toBeNull();
    expect(quoteOfferInvalidReason({ ...base, couponCode: null, coupon: null })).toBeNull();
  });
  it('plan desactivado salvo que sea el suyo', () => {
    const plan = { id: 'p1', isActive: false };
    expect(quoteOfferInvalidReason({ ...base, plan })).toBe('plan_inactive');
    expect(quoteOfferInvalidReason({ ...base, plan, tenantPlanId: 'p1' })).toBeNull();
  });
  it('cupón borrado, desactivado, caducado, agotado, de otro plan o ya usado', () => {
    expect(quoteOfferInvalidReason({ ...base, coupon: null })).toBe('coupon_missing');
    expect(quoteOfferInvalidReason({ ...base, coupon: { ...base.coupon, isActive: false } })).toBe(
      'coupon_inactive',
    );
    expect(
      quoteOfferInvalidReason({
        ...base,
        coupon: { ...base.coupon, validUntil: new Date('2026-12-01T00:00:00Z') },
      }),
    ).toBe('coupon_expired');
    expect(
      quoteOfferInvalidReason({ ...base, coupon: { ...base.coupon, maxUses: 1, usedCount: 1 } }),
    ).toBe('coupon_exhausted');
    expect(
      quoteOfferInvalidReason({ ...base, coupon: { ...base.coupon, planIds: ['otro'] } }),
    ).toBe('coupon_not_for_plan');
    expect(
      quoteOfferInvalidReason({
        ...base,
        couponRedeemed: true,
        coupon: { ...base.coupon, oncePerTenant: true },
      }),
    ).toBe('coupon_already_used');
  });
  it('el tenant que ya lo canjeó no gasta otro uso; el que lo tiene asignado lo conserva', () => {
    const agotado = { ...base.coupon, maxUses: 1, usedCount: 1 };
    expect(quoteOfferInvalidReason({ ...base, coupon: agotado, couponRedeemed: true })).toBeNull();
    expect(
      quoteOfferInvalidReason({
        ...base,
        coupon: { ...agotado, isActive: false },
        couponAssigned: true,
      }),
    ).toBeNull();
  });
});

describe('quoteOfferCatalogChanges', () => {
  const sent = {
    planPriceMonthly: 79,
    planPriceYearly: 790,
    planPublic: true,
    addons: [{ addonId: 'a1', name: 'IA', price: 12 }],
  };
  const plan = { name: 'Starter', isPublic: true, priceMonthly: 79, priceYearly: 790 };
  it('sin cambios', () => {
    expect(
      quoteOfferCatalogChanges({
        cycle: 'monthly',
        sent,
        plan,
        addonPrices: new Map([['a1', 12]]),
      }),
    ).toEqual([]);
  });
  it('precio del plan según el ciclo, de un extra y plan oculto', () => {
    const changes = quoteOfferCatalogChanges({
      cycle: 'yearly',
      sent,
      plan: { ...plan, isPublic: false, priceMonthly: 89, priceYearly: 890 },
      addonPrices: new Map([['a1', 15]]),
    });
    expect(changes.map((c) => c.kind)).toEqual(['plan_price', 'addon_price', 'plan_hidden']);
    expect(changes[0]).toMatchObject({ from: 790, to: 890 });
    expect(changes[1]).toMatchObject({ from: 12, to: 15 });
  });
  it('el mensual no avisa del anual; un plan que ya era oculto no avisa', () => {
    expect(
      quoteOfferCatalogChanges({
        cycle: 'monthly',
        sent: { ...sent, planPublic: false },
        plan: { ...plan, isPublic: false, priceYearly: 990 },
        addonPrices: new Map(),
      }),
    ).toEqual([]);
  });
  it('sin el catálogo de la foto (propuestas antiguas) no avisa', () => {
    expect(
      quoteOfferCatalogChanges({
        cycle: 'monthly',
        sent: null,
        plan: { ...plan, priceMonthly: 1 },
        addonPrices: new Map(),
      }),
    ).toEqual([]);
  });
});

describe('applicationFeeEffectivePct', () => {
  it('comisión entre cobrado, dos decimales', () => {
    expect(applicationFeeEffectivePct(2.5, 100)).toBe(2.5);
    expect(applicationFeeEffectivePct(1, 3)).toBe(33.33);
    expect(applicationFeeEffectivePct(1, 0)).toBeNull();
  });
});
