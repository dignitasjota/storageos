import { describe, expect, it } from 'vitest';

import {
  acceptedOfferPrice,
  quoteCouponDurationText,
  quoteOfferContracted,
  quoteOfferEmailLines,
  quoteStatesEqual,
  type QuoteOfferState,
} from './quote-offers';

const base: QuoteOfferState = {
  planId: 'p-starter',
  cycle: 'monthly',
  couponCode: null,
  addons: [],
};

describe('propuestas: ¿contratada?', () => {
  it('compara plan, ciclo, cupón y extras (sin orden y sin mayúsculas en el cupón)', () => {
    const a: QuoteOfferState = {
      ...base,
      couponCode: 'pct10',
      addons: [
        { addonId: 'b', quantity: 2 },
        { addonId: 'a', quantity: 1 },
      ],
    };
    const b: QuoteOfferState = {
      ...base,
      couponCode: 'PCT10',
      addons: [
        { addonId: 'a', quantity: 1 },
        { addonId: 'b', quantity: 2 },
      ],
    };
    expect(quoteStatesEqual(a, b)).toBe(true);
    expect(quoteStatesEqual(a, { ...b, addons: [{ addonId: 'a', quantity: 1 }] })).toBe(false);
    expect(quoteStatesEqual(a, { ...b, cycle: 'yearly' })).toBe(false);
  });

  it('pagar la mensualidad de siempre no acepta una propuesta anual con cupón (A-M2)', () => {
    const offer: QuoteOfferState = { ...base, cycle: 'yearly', couponCode: 'ANUAL' };
    expect(quoteOfferContracted(offer, base, base)).toBe(false);
  });

  it('contratar exactamente lo propuesto la acepta', () => {
    const offer: QuoteOfferState = { ...base, planId: 'p-pro', couponCode: 'X' };
    expect(quoteOfferContracted(offer, { ...offer }, base)).toBe(true);
  });

  it('no se acepta sola si ya tenía eso al enviarla', () => {
    expect(quoteOfferContracted(base, base, base)).toBe(false);
    // Sin foto (propuestas antiguas): basta con que coincida.
    expect(quoteOfferContracted(base, base, null)).toBe(true);
  });
});

describe('correo de la propuesta', () => {
  it('dice cuánto dura el descuento, lo que se paga después y hasta cuándo vale (A-M5)', () => {
    const text = quoteOfferEmailLines(
      {
        cycle: 'monthly',
        lines: [{ label: 'Plan Starter', amount: 79 }],
        couponCode: 'TRES',
        discount: 15.8,
        couponMonths: 3,
        totalAfterCoupon: 79,
        base: 52.23,
        vat: 10.97,
        taxRate: 21,
        total: 63.2,
        monthlyEquivalent: 63.2,
        yearlySaving: null,
      },
      { expiresAt: new Date('2026-12-19T10:00:00Z') },
    ).join('\n');
    expect(text).toContain('los 3 primeros meses');
    expect(text).toMatch(/Cuando se acabe el descuento, la cuota será de 79,00\s€ al mes/);
    expect(text).toContain('vale hasta el 19 de diciembre de 2026');
  });

  it('duración del cupón', () => {
    expect(quoteCouponDurationText(null)).toBe('mientras tengas el plan');
    expect(quoteCouponDurationText(1)).toBe('el primer mes');
  });
});

describe('acceptedOfferPrice (M1: el menor entre la foto y el precio de hoy)', () => {
  it('si el catálogo ha bajado, el de hoy', () => {
    expect(acceptedOfferPrice(49, 39)).toBe(39);
  });
  it('si ha subido, el de la foto', () => {
    expect(acceptedOfferPrice(49, 59)).toBe(49);
  });
  it('sin foto, el de hoy; sin precio de hoy, el de la foto', () => {
    expect(acceptedOfferPrice(null, 59)).toBe(59);
    expect(acceptedOfferPrice(490, null)).toBe(490);
    expect(acceptedOfferPrice(undefined, undefined)).toBeNull();
  });
});
