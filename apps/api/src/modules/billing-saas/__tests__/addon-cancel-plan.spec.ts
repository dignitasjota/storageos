import { addonCancelPlan, nextCuotaBoundary, type AddonCancelInput } from '../addon-cancel-plan';

/** Baja de un extra al final del mes pagado (mejora 6). */
describe('addonCancelPlan', () => {
  const now = new Date('2026-06-15T10:00:00Z');
  const base: AddonCancelInput = {
    rowBillingMode: 'manual',
    nextChargeAt: null,
    createdAt: new Date('2026-03-01T00:00:00Z'),
    subscriptionBillingMode: 'manual',
    currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
    charging: true,
    recentWithoutCharges: false,
    enteredCuotaCharge: false,
  };

  it('en prueba, exento o recién contratado sin cobros: se quita ya', () => {
    expect(addonCancelPlan({ ...base, charging: false }, now)).toEqual({ kind: 'now' });
    expect(
      addonCancelPlan(
        { ...base, recentWithoutCharges: true, nextChargeAt: new Date('2026-06-15T09:00:00Z') },
        now,
      ),
    ).toEqual({ kind: 'now' });
  });

  it('Stripe: al final del periodo, quitando ya la línea sin abono', () => {
    expect(addonCancelPlan({ ...base, rowBillingMode: 'stripe' }, now)).toEqual({
      kind: 'scheduled',
      cancelAt: base.currentPeriodEnd,
      nextChargeAt: base.currentPeriodEnd,
      dropStripeLine: true,
    });
  });

  it('aparte: hasta lo pagado o hasta el final del mes empezado (que se paga)', () => {
    const paid = new Date('2026-07-05T00:00:00Z');
    expect(addonCancelPlan({ ...base, nextChargeAt: paid }, now)).toMatchObject({
      kind: 'scheduled',
      cancelAt: paid,
      nextChargeAt: paid,
    });
    const owed = new Date('2026-05-20T00:00:00Z');
    const plan = addonCancelPlan({ ...base, nextChargeAt: owed }, now);
    expect(plan).toMatchObject({ kind: 'scheduled', nextChargeAt: owed });
    expect(plan.kind === 'scheduled' && plan.cancelAt.toISOString().slice(0, 10)).toBe(
      '2026-06-20',
    );
  });

  it('en la cuota: hasta el fin del periodo; si nunca entró en un cargo, ese mes aparte', () => {
    const sepa = { ...base, subscriptionBillingMode: 'sepa' };
    expect(addonCancelPlan({ ...sepa, enteredCuotaCharge: true }, now)).toEqual({
      kind: 'scheduled',
      cancelAt: base.currentPeriodEnd,
      nextChargeAt: null,
      dropStripeLine: false,
    });
    expect(addonCancelPlan(sepa, now)).toEqual({
      kind: 'scheduled',
      cancelAt: base.currentPeriodEnd,
      nextChargeAt: base.createdAt,
      dropStripeLine: false,
    });
    // Pagado a mano hasta después del periodo: hasta esa fecha.
    const later = new Date('2026-07-20T00:00:00Z');
    expect(addonCancelPlan({ ...sepa, nextChargeAt: later }, now)).toMatchObject({
      cancelAt: later,
      nextChargeAt: later,
    });
  });

  it('nextCuotaBoundary: con la cuota vencida, el siguiente fin de mes por llegar', () => {
    expect(
      nextCuotaBoundary(new Date('2026-05-10T00:00:00Z'), now).toISOString().slice(0, 10),
    ).toBe('2026-07-10');
  });
});
