import {
  addMonthsUtc,
  chargeForPeriods,
  computeSubscriptionDue,
  currentRedsysAttempts,
  cycleMonths,
  effectiveCycle,
  periodsOwed,
  subscriptionDueDate,
  type SubscriptionDueInput,
} from '../platform-due';

describe('platform-due', () => {
  it('addMonthsUtc no desborda el fin de mes', () => {
    const jan31 = new Date('2026-01-31T00:00:00Z');
    expect(addMonthsUtc(jan31, 1).toISOString().slice(0, 10)).toBe('2026-02-28');
    expect(addMonthsUtc(jan31, 2).toISOString().slice(0, 10)).toBe('2026-03-31');
    expect(addMonthsUtc(new Date('2028-01-31T10:00:00Z'), 1).toISOString()).toBe(
      '2028-02-29T10:00:00.000Z',
    );
  });

  it('periodsOwed cuenta una cuota por cada periodo empezado', () => {
    const since = new Date('2026-01-10T00:00:00Z');
    expect(periodsOwed(since, new Date('2026-01-20T00:00:00Z'), 1, false)).toBe(1);
    expect(periodsOwed(since, new Date('2026-02-10T00:00:00Z'), 1, false)).toBe(2);
    expect(periodsOwed(since, new Date('2026-04-15T00:00:00Z'), 1, false)).toBe(4);
    expect(periodsOwed(since, new Date('2026-04-15T00:00:00Z'), 12, false)).toBe(1);
    expect(periodsOwed(since, new Date('2026-04-15T00:00:00Z'), 1, true)).toBe(1);
  });

  it('subscriptionDueDate: Stripe desde el inicio del periodo que falló', () => {
    const base = {
      currentPeriodStart: new Date('2026-03-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-04-01T00:00:00Z'),
      manualExtensionDays: 3,
    };
    expect(
      subscriptionDueDate({ ...base, billingMode: 'stripe', stripeSubscriptionId: 'sub_1' })
        .toISOString()
        .slice(0, 10),
    ).toBe('2026-03-04');
    expect(
      subscriptionDueDate({ ...base, billingMode: 'manual', stripeSubscriptionId: null }),
    ).toEqual(base.currentPeriodEnd);
  });
});

describe('computeSubscriptionDue (definición única de la deuda)', () => {
  const withVat = { includeVat: true, taxRate: 21 };
  const plusVat = { includeVat: false, taxRate: 21 };
  const now = new Date('2026-06-15T10:00:00Z');
  const starter = { name: 'Starter', priceMonthly: 79, priceYearly: 790 };

  function input(over: Partial<SubscriptionDueInput> = {}): SubscriptionDueInput {
    return {
      tenant: { status: 'active', billingExempt: false },
      status: 'active',
      billingMode: 'manual',
      billingCycle: 'monthly',
      stripeSubscriptionId: null,
      currentPeriodStart: new Date('2026-03-10T00:00:00Z'),
      currentPeriodEnd: new Date('2026-04-10T00:00:00Z'),
      manualExtensionDays: 0,
      plan: starter,
      addons: [],
      ...over,
    };
  }

  it('ciclo: el guardado; SEPA y Redsys, siempre mensual', () => {
    expect(effectiveCycle({ billingMode: 'manual', billingCycle: 'yearly' })).toBe('yearly');
    expect(effectiveCycle({ billingMode: 'manual', billingCycle: 'monthly' })).toBe('monthly');
    expect(effectiveCycle({ billingMode: 'sepa', billingCycle: 'yearly' })).toBe('monthly');
    expect(effectiveCycle({ billingMode: 'redsys', billingCycle: 'yearly' })).toBe('monthly');
    expect(cycleMonths('yearly')).toBe(12);
  });

  it('pago a mano mensual: una cuota por mes vencido, aunque el periodo «dure» mucho', () => {
    // El inicio del periodo de hace meses ya no lo convierte en anual.
    const due = computeSubscriptionDue(
      input({ currentPeriodStart: new Date('2025-01-01T00:00:00Z') }),
      now,
      withVat,
    );
    expect(due.cycle).toBe('monthly');
    expect(due.overdue?.periods).toBe(3);
    expect(due.overdue?.amount).toBe(237);
    expect(due.overdue?.pendingAmount).toBe(237);
    expect(due.overdue?.installments.map((i) => i.date.toISOString().slice(0, 10))).toEqual([
      '2026-04-10',
      '2026-05-10',
      '2026-06-10',
    ]);
    expect(due.pendingTotal).toBe(237);
  });

  it('anual guardado: cuota anual cada 12 meses; con precios +IVA, con el IVA', () => {
    const due = computeSubscriptionDue(input({ billingCycle: 'yearly' }), now, plusVat);
    expect(due.periodMonths).toBe(12);
    expect(due.overdue?.periods).toBe(1);
    expect(due.overdue?.amount).toBe(955.9);
    expect(due.periodLines[0]?.label).toBe('Plan Starter (anual)');
  });

  it('Basic con trasteros de más: van en la cuota también pagando a mano', () => {
    const due = computeSubscriptionDue(
      input({
        plan: { name: 'Basic', priceMonthly: 19, priceYearly: 0 },
        currentPeriodEnd: new Date('2026-06-10T00:00:00Z'),
        addons: [
          {
            id: 'u',
            name: 'Trasteros de más',
            priceMonthly: 1,
            quantity: 30,
            billingMode: 'manual',
            nextChargeAt: null,
            suspendedAt: null,
            isSystem: true,
          },
        ],
      }),
      now,
      withVat,
    );
    expect(due.overdue?.amount).toBe(49);
    expect(due.addons).toEqual([]);
  });

  it('SEPA: un extra pagado a mano por adelantado no entra en la cuota hasta su fecha', () => {
    const due = computeSubscriptionDue(
      input({
        billingMode: 'sepa',
        currentPeriodEnd: new Date('2026-05-10T00:00:00Z'),
        addons: [
          {
            id: 'x',
            name: 'Extra',
            priceMonthly: 15,
            quantity: 1,
            billingMode: 'manual',
            // Pagado a mano hasta el 10 de julio.
            nextChargeAt: new Date('2026-07-10T00:00:00Z'),
            suspendedAt: null,
            isSystem: false,
          },
        ],
      }),
      now,
      withVat,
    );
    expect(due.periodGross).toBe(94);
    // Vencidas el 10-5 y el 10-6: sin el extra (ya pagado).
    expect(due.overdue?.installments.map((i) => i.amount)).toEqual([79, 79]);
    expect(due.nextCharge?.total).toBe(79);
    // La tercera (10-7) ya lo lleva.
    expect(due.chargeSchedule[2]?.gross).toBe(94);
    expect(chargeForPeriods(due, 2).total).toBe(158);
    expect(chargeForPeriods(due, 3).total).toBe(252);
  });

  it('baja programada: aparte no cobra meses desde la baja; en la cuota, la cuota de esa fecha ya no lo lleva', () => {
    const extra = {
      id: 'x',
      name: 'Extra',
      priceMonthly: 15,
      quantity: 1,
      billingMode: 'manual',
      suspendedAt: null,
      isSystem: false,
    };
    // Aparte: debe desde el 1-4 y la baja es el 1-5 → un mes, aunque hoy sea junio.
    const manual = computeSubscriptionDue(
      input({
        currentPeriodEnd: new Date('2026-07-10T00:00:00Z'),
        addons: [
          {
            ...extra,
            nextChargeAt: new Date('2026-04-01T00:00:00Z'),
            cancelAt: new Date('2026-05-01T00:00:00Z'),
          },
        ],
      }),
      now,
      withVat,
    );
    expect(manual.addons[0]?.overdue).toMatchObject({ periods: 1, amount: 15 });
    // Pagado hasta la baja: nada.
    const paidUp = computeSubscriptionDue(
      input({
        addons: [
          {
            ...extra,
            nextChargeAt: new Date('2026-07-01T00:00:00Z'),
            cancelAt: new Date('2026-07-01T00:00:00Z'),
          },
        ],
      }),
      now,
      withVat,
    );
    expect(paidUp.addons[0]?.overdue).toBeNull();

    // En la cuota (SEPA) sin deuda aparte: va en las cuotas anteriores a la baja.
    const sepa = computeSubscriptionDue(
      input({
        billingMode: 'sepa',
        currentPeriodEnd: new Date('2026-07-10T00:00:00Z'),
        addons: [{ ...extra, nextChargeAt: null, cancelAt: new Date('2026-08-10T00:00:00Z') }],
      }),
      now,
      withVat,
    );
    expect(sepa.nextCharge?.total).toBe(94);
    expect(sepa.chargeSchedule[1]?.gross).toBe(79);
    expect(sepa.addons).toHaveLength(0);

    // En la cuota con un mes que debe aparte (contratado tras la última cuota):
    // fuera de las cuotas y cobrado aparte hasta la baja.
    const owed = computeSubscriptionDue(
      input({
        billingMode: 'sepa',
        currentPeriodEnd: new Date('2026-07-10T00:00:00Z'),
        addons: [
          {
            ...extra,
            nextChargeAt: new Date('2026-06-12T00:00:00Z'),
            cancelAt: new Date('2026-07-10T00:00:00Z'),
          },
        ],
      }),
      now,
      withVat,
    );
    expect(owed.nextCharge?.total).toBe(79);
    expect(owed.addons[0]?.overdue).toMatchObject({ periods: 1, amount: 15 });
  });

  it('Stripe impagado: una cuota (la que reintenta Stripe), desde el inicio del periodo', () => {
    const due = computeSubscriptionDue(
      input({
        status: 'past_due',
        billingMode: 'stripe',
        billingCycle: 'yearly',
        stripeSubscriptionId: 'sub_1',
        currentPeriodStart: new Date('2026-06-01T00:00:00Z'),
        currentPeriodEnd: new Date('2027-06-01T00:00:00Z'),
      }),
      now,
      withVat,
    );
    expect(due.overdue?.since.toISOString().slice(0, 10)).toBe('2026-06-01');
    expect(due.overdue?.periods).toBe(1);
    expect(due.overdue?.amount).toBe(790);
  });

  it('SEPA: con mandato firmado y sin remesa no es impago; devuelto, sí; en remesa, en el banco', () => {
    const base = input({ billingMode: 'sepa', currentPeriodEnd: new Date('2026-06-10T00:00:00Z') });
    const awaiting = computeSubscriptionDue(
      { ...base, sepa: { mandateSigned: true, items: [] } },
      now,
      withVat,
    );
    expect(awaiting.overdue?.collecting).toBe('sepa_awaiting_remittance');
    expect(awaiting.overdue?.pendingAmount).toBe(0);
    const inBank = computeSubscriptionDue(
      {
        ...base,
        sepa: {
          mandateSigned: true,
          items: [{ periodCovered: new Date('2026-06-10T00:00:00Z'), itemStatus: 'pending' }],
        },
      },
      now,
      withVat,
    );
    expect(inBank.overdue?.collecting).toBe('sepa_bank');
    expect(inBank.overdue?.installments[0]?.inBank).toBe(true);
    expect(inBank.overdue?.pendingAmount).toBe(0);
    const bounced = computeSubscriptionDue(
      {
        ...base,
        sepa: {
          mandateSigned: true,
          items: [{ periodCovered: new Date('2026-06-10T00:00:00Z'), itemStatus: 'bounced' }],
        },
      },
      now,
      withVat,
    );
    expect(bounced.overdue?.collecting).toBeNull();
    expect(bounced.overdue?.sepaBounced).toBe(true);
    expect(bounced.overdue?.pendingAmount).toBe(79);
    const noMandate = computeSubscriptionDue(base, now, withVat);
    expect(noMandate.overdue?.pendingAmount).toBe(79);
  });

  it('SEPA: la devolución se decide por lo que pasó después, no por la fecha de la cuota', () => {
    // Venía de solo lectura: el cobro empezó «hoy» y el adeudo devuelto cubría
    // otra fecha. Antes la cuota quedaba «esperando remesa» y no se reclamaba.
    const base = input({ billingMode: 'sepa', currentPeriodEnd: new Date('2026-06-03T00:00:00Z') });
    const bounced = computeSubscriptionDue(
      {
        ...base,
        sepa: {
          mandateSigned: true,
          items: [
            {
              periodCovered: new Date('2026-05-20T00:00:00Z'),
              itemStatus: 'bounced',
              createdAt: new Date('2026-05-15T00:00:00Z'),
              bouncedAt: new Date('2026-06-05T00:00:00Z'),
            },
          ],
        },
      },
      now,
      withVat,
    );
    expect(bounced.overdue?.collecting).toBeNull();
    expect(bounced.overdue?.pendingAmount).toBe(79);
    expect(bounced.overdue?.sepaBounced).toBe(true);

    // Tras la devolución ya hay otro adeudo (el reintento, cobrado): resuelta.
    const retried = computeSubscriptionDue(
      {
        ...base,
        sepa: {
          mandateSigned: true,
          items: [
            {
              periodCovered: new Date('2026-05-20T00:00:00Z'),
              itemStatus: 'bounced',
              createdAt: new Date('2026-05-15T00:00:00Z'),
              bouncedAt: new Date('2026-05-25T00:00:00Z'),
            },
            {
              periodCovered: new Date('2026-05-20T00:00:00Z'),
              itemStatus: 'collected',
              createdAt: new Date('2026-05-28T00:00:00Z'),
            },
          ],
        },
      },
      now,
      withVat,
    );
    expect(retried.overdue?.collecting).toBe('sepa_awaiting_remittance');
    expect(retried.overdue?.pendingAmount).toBe(0);
    expect(retried.overdue?.sepaBounced).toBe(false);
  });

  it('SEPA: cuota a cuota; la devuelta es impago aunque la siguiente espere remesa', () => {
    const due = computeSubscriptionDue(
      {
        ...input({ billingMode: 'sepa', currentPeriodEnd: new Date('2026-05-10T00:00:00Z') }),
        sepa: {
          mandateSigned: true,
          items: [
            {
              periodCovered: new Date('2026-05-10T00:00:00Z'),
              itemStatus: 'bounced',
              createdAt: new Date('2026-05-05T00:00:00Z'),
              bouncedAt: new Date('2026-05-20T00:00:00Z'),
            },
          ],
        },
      },
      now,
      withVat,
    );
    expect(due.overdue?.periods).toBe(2);
    expect(due.overdue?.installments.map((i) => i.awaitingRemittance)).toEqual([false, true]);
    expect(due.overdue?.pendingAmount).toBe(79);
  });

  it('SEPA: fuera de las remesas (dos devoluciones) todo lo vencido es impago', () => {
    const due = computeSubscriptionDue(
      {
        ...input({ billingMode: 'sepa', currentPeriodEnd: new Date('2026-05-10T00:00:00Z') }),
        sepa: { mandateSigned: true, excluded: true, items: [] },
      },
      now,
      withVat,
    );
    expect(due.overdue?.collecting).toBeNull();
    expect(due.overdue?.pendingAmount).toBe(158);
  });

  it('SEPA: un adeudo de varias cuotas las pone todas en el banco', () => {
    const due = computeSubscriptionDue(
      {
        ...input({ billingMode: 'sepa', currentPeriodEnd: new Date('2026-04-10T00:00:00Z') }),
        sepa: {
          mandateSigned: true,
          items: [
            { periodCovered: new Date('2026-04-10T00:00:00Z'), itemStatus: 'pending', periods: 3 },
          ],
        },
      },
      now,
      withVat,
    );
    expect(due.overdue?.periods).toBe(3);
    expect(due.overdue?.installments.every((i) => i.inBank)).toBe(true);
    expect(due.overdue?.collecting).toBe('sepa_bank');
  });

  it('Redsys: un cobro sin respuesta no es impago; con intentos por delante, sí, marcado', () => {
    const base = input({
      billingMode: 'redsys',
      currentPeriodEnd: new Date('2026-06-14T00:00:00Z'),
    });
    const charging = computeSubscriptionDue(
      { ...base, redsys: { hasCard: true, attempts: [{ status: 'charging', createdAt: now }] } },
      now,
      withVat,
    );
    expect(charging.overdue?.collecting).toBe('redsys_charging');
    expect(charging.overdue?.pendingAmount).toBe(0);
    const retrying = computeSubscriptionDue(
      { ...base, redsys: { hasCard: true, attempts: [{ status: 'failed', createdAt: now }] } },
      now,
      withVat,
    );
    expect(retrying.overdue?.collecting).toBe('redsys_retrying');
    expect(retrying.overdue?.pendingAmount).toBe(79);
    // 48 h sin respuesta: lo resuelve el super admin; tampoco es impago.
    const unanswered = computeSubscriptionDue(
      {
        ...base,
        redsys: {
          hasCard: true,
          attempts: [{ status: 'charging', createdAt: new Date(now.getTime() - 49 * 3_600_000) }],
        },
      },
      now,
      withVat,
    );
    expect(unanswered.overdue?.collecting).toBe('redsys_unanswered');
    expect(unanswered.overdue?.pendingAmount).toBe(0);
    // Cobrado y sin registrar: no es impago (se reintenta el registro).
    const unregistered = computeSubscriptionDue(
      {
        ...base,
        redsys: { hasCard: true, attempts: [{ status: 'paid_unregistered', createdAt: now }] },
      },
      now,
      withVat,
    );
    expect(unregistered.overdue?.collecting).toBe('redsys_charging');
    expect(unregistered.overdue?.pendingAmount).toBe(0);
    // Tres rechazados: ya no hay reintentos.
    const exhausted = computeSubscriptionDue(
      {
        ...base,
        redsys: {
          hasCard: true,
          attempts: [1, 2, 3].map(() => ({ status: 'failed', createdAt: now })),
        },
      },
      now,
      withVat,
    );
    expect(exhausted.overdue?.collecting).toBeNull();
    expect(exhausted.overdue?.redsysAttempts).toBe(3);
  });

  it('los intentos cuentan desde el último cobro registrado', () => {
    const t = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const attempts = currentRedsysAttempts([
      { status: 'failed', createdAt: t(100), paymentId: null },
      { status: 'paid', createdAt: t(50), paymentId: 'p1' },
      { status: 'failed', createdAt: t(10), paymentId: null },
      { status: 'paid', createdAt: t(1), paymentId: null },
    ]);
    expect(attempts.map((a) => a.status)).toEqual(['paid_unregistered', 'failed']);
  });

  it('prueba, solo lectura, exenta o de baja: no debe ni se le cobra', () => {
    for (const over of [
      { tenant: { status: 'trial', billingExempt: false } },
      { status: 'expired' },
      { tenant: { status: 'active', billingExempt: true } },
      { tenant: { status: 'cancelled', billingExempt: false } },
    ] as Partial<SubscriptionDueInput>[]) {
      const due = computeSubscriptionDue(input(over), now, withVat);
      expect(due.overdue).toBeNull();
      expect(due.charging).toBe(false);
      expect(due.nextCharge).toBeNull();
    }
  });

  it('extras aparte: un mes por cada mes vencido; los de la prueba, desde que acabó', () => {
    const addon = {
      id: 'a',
      name: 'Seguros',
      priceMonthly: 6,
      quantity: 1,
      billingMode: 'manual',
      nextChargeAt: new Date('2026-03-01T00:00:00Z'),
      suspendedAt: null,
      isSystem: false,
    };
    const due = computeSubscriptionDue(
      input({ currentPeriodEnd: new Date('2026-07-10T00:00:00Z'), addons: [addon] }),
      now,
      withVat,
    );
    expect(due.overdue).toBeNull();
    expect(due.addons[0]?.overdue?.periods).toBe(4);
    expect(due.addons[0]?.overdue?.amount).toBe(24);
    const afterTrial = computeSubscriptionDue(
      input({
        tenant: {
          status: 'active',
          billingExempt: false,
          trialEndedAt: new Date('2026-06-01T00:00:00Z'),
        },
        currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
        addons: [addon],
      }),
      now,
      withVat,
    );
    expect(afterTrial.addons[0]?.overdue?.periods).toBe(1);
    // En prueba no se cobra.
    const inTrial = computeSubscriptionDue(
      input({ tenant: { status: 'trial', billingExempt: false }, addons: [addon] }),
      now,
      withVat,
    );
    expect(inTrial.addons[0]?.overdue).toBeNull();
  });

  it('cupón vigente: descuenta las cuotas que le quedan', () => {
    const due = computeSubscriptionDue(
      input({
        currentPeriodEnd: new Date('2026-05-10T00:00:00Z'),
        coupon: {
          code: 'MITAD',
          couponId: 'c',
          discountType: 'percentage',
          discountValue: 50,
          months: 1,
          startsAt: null,
        },
      }),
      now,
      withVat,
    );
    expect(due.overdue?.installments.map((i) => i.amount)).toEqual([39.5, 79]);
    expect(due.overdue?.amount).toBe(118.5);
    // La próxima cuota es la del 10-5 (la primera sin pagar), con el descuento;
    // la del mes siguiente ya va sin él.
    expect(due.nextCharge?.total).toBe(39.5);
    expect(due.chargeSchedule[1]?.discount).toBe(0);
    expect(chargeForPeriods(due, 2)).toEqual({
      gross: 158,
      discount: 39.5,
      total: 118.5,
      couponPeriods: 1,
    });
  });

  it('baja pedida o programada: sin próxima cuota', () => {
    const due = computeSubscriptionDue(
      input({
        currentPeriodEnd: new Date('2026-07-10T00:00:00Z'),
        cancelRequestedAt: new Date('2026-06-01T00:00:00Z'),
      }),
      now,
      withVat,
    );
    expect(due.nextCharge).toBeNull();
    expect(due.cancelAt?.toISOString().slice(0, 10)).toBe('2026-07-10');
  });

  it('decisión 8: un anual de un plan sin precio anual se cobra mensual (antes, 0 €)', () => {
    const due = computeSubscriptionDue(
      input({
        billingCycle: 'yearly',
        plan: { name: 'Sin anual', priceMonthly: 99, priceYearly: 0 },
        currentPeriodEnd: new Date('2026-03-01T00:00:00Z'),
      }),
      now,
      withVat,
    );
    expect(due.cycle).toBe('monthly');
    expect(due.overdue?.periods).toBe(4);
    expect(due.overdue?.amount).toBe(396);
    expect(effectiveCycle({ billingMode: 'manual', billingCycle: 'yearly' }, starter)).toBe(
      'yearly',
    );
  });

  it('decisión 1: con SEPA el cupón descuenta el plan y los trasteros de más, no los extras', () => {
    const due = computeSubscriptionDue(
      input({
        billingMode: 'sepa',
        currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
        addons: [
          {
            id: 'x',
            name: 'Extra',
            priceMonthly: 18,
            quantity: 1,
            billingMode: 'manual',
            nextChargeAt: null,
            suspendedAt: null,
            isSystem: false,
          },
        ],
        coupon: {
          code: 'DIEZ',
          couponId: 'c',
          discountType: 'percentage',
          discountValue: 10,
          months: null,
          startsAt: null,
        },
      }),
      now,
      withVat,
    );
    expect(due.nextCharge?.total).toBe(89.1);
  });

  it('decisión 2: «tres meses» en anual descuenta 3/12 de la anualidad, una vez', () => {
    const due = computeSubscriptionDue(
      input({
        billingCycle: 'yearly',
        currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
        coupon: {
          code: 'MITAD',
          couponId: 'c',
          discountType: 'percentage',
          discountValue: 50,
          months: 3,
          startsAt: null,
        },
      }),
      now,
      withVat,
    );
    expect(due.nextCharge?.total).toBe(691.25);
    expect(due.chargeSchedule[1]?.discount).toBe(0);
    expect(due.coupon?.remainingPeriods).toBe(1);
  });

  it('el cupón ya empezado cuenta sus meses desde su inicio', () => {
    const due = computeSubscriptionDue(
      input({
        currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
        coupon: {
          code: 'TRES',
          couponId: 'c',
          discountType: 'fixed',
          discountValue: 10,
          months: 3,
          startsAt: new Date('2026-05-01T00:00:00Z'),
        },
      }),
      now,
      plusVat,
    );
    // 1-5 y 1-6 ya pagadas; queda el 1-7 con 10 € de base (12,10 € con IVA).
    expect(due.chargeSchedule.map((c) => c.discount).slice(0, 2)).toEqual([12.1, 0]);
  });
});
