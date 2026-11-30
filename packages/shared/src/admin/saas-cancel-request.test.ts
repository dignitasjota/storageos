import { describe, expect, it } from 'vitest';

import {
  saasCancelVoidedByPayment,
  saasCancelEffectiveAt,
  saasCancelEligibility,
  saasCancelIsDue,
  type SaasCancelEligibilityInput,
} from './saas-cancel-request';

const base: SaasCancelEligibilityInput = {
  billingExempt: false,
  billingMode: 'manual',
  stripeSubscriptionId: null,
  planPriceMonthly: 49,
  status: 'active',
  alreadyRequested: false,
};

describe('saasCancelEligibility', () => {
  it('permite pedir la baja a un tenant de pago manual activo', () => {
    expect(saasCancelEligibility(base)).toEqual({ ok: true });
  });

  it('también con el pago atrasado (sigue en su periodo vencido)', () => {
    expect(saasCancelEligibility({ ...base, status: 'past_due' })).toEqual({ ok: true });
  });

  it('rechaza a un tenant de Stripe o SEPA/Redsys (cancelan por su vía)', () => {
    for (const billingMode of ['stripe', 'sepa', 'redsys']) {
      const r = saasCancelEligibility({ ...base, billingMode });
      expect(r).toMatchObject({ ok: false, code: 'not_manual_billing' });
    }
    const residual = saasCancelEligibility({ ...base, stripeSubscriptionId: 'sub_x' });
    expect(residual).toMatchObject({ ok: false, code: 'not_manual_billing' });
  });

  it('rechaza un plan gratuito', () => {
    expect(saasCancelEligibility({ ...base, planPriceMonthly: 0 })).toMatchObject({
      ok: false,
      code: 'no_paid_plan',
    });
  });

  it('rechaza cuentas exentas, en prueba y ya no activas', () => {
    expect(saasCancelEligibility({ ...base, billingExempt: true })).toMatchObject({
      code: 'exempt_account',
    });
    expect(saasCancelEligibility({ ...base, status: 'trial' })).toMatchObject({
      code: 'trial_not_paying',
    });
    expect(saasCancelEligibility({ ...base, status: 'expired' })).toMatchObject({
      code: 'subscription_not_active',
    });
  });

  it('409 si ya hay una petición pendiente', () => {
    expect(saasCancelEligibility({ ...base, alreadyRequested: true })).toMatchObject({
      ok: false,
      code: 'cancel_request_exists',
    });
  });
});

describe('fecha efectiva de la baja', () => {
  const end = new Date('2027-03-31T00:00:00.000Z');

  it('es el fin del periodo pagado, sin adelantarlo', () => {
    const eff = saasCancelEffectiveAt(end);
    expect(eff.getTime()).toBe(end.getTime());
    expect(eff).not.toBe(end); // copia, no la misma referencia
  });

  it('se aplica solo cuando ya ha llegado el fin del periodo', () => {
    expect(saasCancelIsDue(end, new Date('2027-03-30T23:59:59.000Z'))).toBe(false);
    expect(saasCancelIsDue(end, new Date('2027-03-31T00:00:00.000Z'))).toBe(true);
    expect(saasCancelIsDue(end, new Date('2027-04-02T10:00:00.000Z'))).toBe(true);
  });
});

describe('pago manual y petición de baja', () => {
  it('un pago que extiende el periodo anula la petición pendiente', () => {
    expect(saasCancelVoidedByPayment({ extendsPeriod: true, hadRequest: true })).toBe(true);
  });
  it('un cobro puntual (extra) no la anula', () => {
    expect(saasCancelVoidedByPayment({ extendsPeriod: false, hadRequest: true })).toBe(false);
  });
  it('sin petición no hay nada que anular', () => {
    expect(saasCancelVoidedByPayment({ extendsPeriod: true, hadRequest: false })).toBe(false);
  });
});
