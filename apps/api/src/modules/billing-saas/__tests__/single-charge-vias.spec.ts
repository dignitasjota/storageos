import {
  computeChargeSeries,
  computeSubscriptionCharge,
  monthlyNetOf,
  type SubscriptionChargeInput,
} from '@storageos/shared';

import { tenantMrr } from '../../../common/saas-metrics';
import { computeSubscriptionDue, type SubscriptionDueInput } from '../platform-due';

/**
 * Un mismo tenant de ejemplo por todas las vías que calculan su cuota: la
 * deuda y la remesa SEPA (`computeSubscriptionDue`), el pago a mano
 * (`computeChargeSeries`), el simulador y el cupón de Stripe
 * (`computeSubscriptionCharge`) y el MRR (`tenantMrr`). Deben dar el mismo
 * céntimo: si una vía se aparta del cálculo único, esta prueba falla.
 */
describe('cálculo único de la cuota: todas las vías dan lo mismo', () => {
  const plusVat = { includeVat: false, taxRate: 21 };
  const now = new Date('2026-06-15T10:00:00Z');
  const periodEnd = new Date('2026-07-01T00:00:00Z');
  // Basic: 25 trasteros incluidos a 1 €; 10 de más al precio congelado de 1,20 €
  // (decisión 14); un extra de 15 € que va en la cuota; cupón del 20 % 3 meses.
  const plan = { name: 'Basic', priceMonthly: 25, priceYearly: 0, includedUnits: 25 };
  const extraUnits = { quantity: 10, unitPrice: 1.2, name: 'Trasteros de más' };
  const addon = { id: 'a1', name: 'WhatsApp', unitPrice: 15, quantity: 1 };
  const coupon = {
    code: 'BIENVENIDA',
    discountType: 'percentage' as const,
    discountValue: 20,
    monthsLeft: 3,
  };

  const chargeInput: SubscriptionChargeInput = {
    plan,
    cycle: 'monthly',
    extraUnits,
    addons: [addon],
    coupon,
    pricing: plusVat,
  };

  function dueInput(billingMode: string): SubscriptionDueInput {
    return {
      tenant: { status: 'active', billingExempt: false },
      status: 'active',
      billingMode,
      billingCycle: 'monthly',
      stripeSubscriptionId: null,
      currentPeriodStart: new Date('2026-06-01T00:00:00Z'),
      currentPeriodEnd: periodEnd,
      manualExtensionDays: 0,
      plan,
      addons: [
        {
          id: 'u1',
          name: extraUnits.name,
          priceMonthly: extraUnits.unitPrice,
          quantity: extraUnits.quantity,
          billingMode: 'manual',
          nextChargeAt: null,
          suspendedAt: null,
          isSystem: true,
        },
        {
          id: addon.id,
          name: addon.name,
          priceMonthly: addon.unitPrice,
          quantity: addon.quantity,
          billingMode: 'manual',
          nextChargeAt: null,
          suspendedAt: null,
          isSystem: false,
        },
      ],
      coupon: {
        code: coupon.code,
        couponId: 'c1',
        discountType: 'percentage',
        discountValue: 20,
        months: 3,
        startsAt: periodEnd,
      },
      sepa: { mandateSigned: true, items: [] },
    };
  }

  const reference = computeSubscriptionCharge(chargeInput);

  it('la referencia: el cupón solo descuenta el plan y los trasteros de más (decisión 1)', () => {
    // Base sin IVA 25 + 12 = 37; −20 % = −7,40; con el extra 37 − 7,40 + 15 = 44,60.
    expect(reference.discountNet).toBeCloseTo(7.4, 2);
    expect(reference.base).toBeCloseTo(44.6, 2);
    expect(reference.total).toBeCloseTo(53.97, 2);
  });

  it('deuda y remesa SEPA: la próxima cuota es la misma', () => {
    const due = computeSubscriptionDue(dueInput('sepa'), now, plusVat);
    expect(due.nextCharge?.total).toBeCloseTo(reference.total, 2);
    expect(due.periodGross).toBeCloseTo(reference.gross, 2);
    expect(due.chargeSchedule[0]?.discount).toBeCloseTo(reference.discount, 2);
    // A los 3 meses acaba el cupón (decisión 2) y la cuota sube a la de lista.
    expect(due.chargeSchedule[3]?.discount ?? 0).toBe(0);
  });

  it('pago a mano de tres meses: tres cuotas como la del simulador', () => {
    const series = computeChargeSeries(chargeInput, 3);
    expect(series.couponMonthsUsed).toBe(3);
    expect(series.discount).toBeCloseTo(reference.discount * 3, 2);
    // El cuarto mes ya va sin descuento.
    const four = computeChargeSeries(chargeInput, 4);
    expect(four.discount).toBeCloseTo(reference.discount * 3, 2);
  });

  it('Stripe: con «+IVA» el cupón se manda sin IVA (Stripe suma el impuesto después)', () => {
    expect(Math.round(reference.discountNet * 100)).toBe(740);
    expect(reference.discount).toBeCloseTo(reference.discountNet * 1.21, 2);
  });

  it('MRR: lo que aporta al mes coincide con el cálculo único', () => {
    const mrr = tenantMrr(
      { billingMode: 'sepa', billingCycle: 'monthly', plan },
      {
        addonsMonthly: extraUnits.unitPrice * extraUnits.quantity + addon.unitPrice,
        discountMonthly: monthlyNetOf(reference).discount,
        pricing: plusVat,
      },
    );
    expect(mrr.total).toBeCloseTo(monthlyNetOf(reference).total, 2);
    expect(mrr.total).toBeCloseTo(reference.base, 2);
  });

  it('anual: «primeras N cuotas» son N/12 de la anualidad, una vez', () => {
    const yearly = computeSubscriptionCharge({
      plan: { name: 'Starter', priceMonthly: 79, priceYearly: 790 },
      cycle: 'yearly',
      coupon,
      pricing: { includeVat: true, taxRate: 21 },
    });
    expect(yearly.discount).toBeCloseTo(790 * 0.2 * (3 / 12), 2);
  });
});
