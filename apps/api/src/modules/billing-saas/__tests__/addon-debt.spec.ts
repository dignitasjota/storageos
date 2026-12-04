import { addMonthsUtc, computeSubscriptionDue, periodsOwed } from '../platform-due';
import { reactivationNextCharge } from '../saas-addons.service';

import type { SubscriptionDueInput } from '../platform-due';

/**
 * Decisión 9: un extra impagado que se suspende o se cancela conserva su
 * deuda (congelada el día de la suspensión) hasta que se cobre o se condone.
 */
describe('deuda de los extras suspendidos o cancelados', () => {
  const withVat = { includeVat: true, taxRate: 21 };
  const now = new Date('2026-06-15T10:00:00Z');
  function input(over: Partial<SubscriptionDueInput> = {}): SubscriptionDueInput {
    return {
      tenant: { status: 'active', billingExempt: false },
      status: 'active',
      billingMode: 'manual',
      billingCycle: 'monthly',
      stripeSubscriptionId: null,
      currentPeriodStart: new Date('2026-06-01T00:00:00Z'),
      currentPeriodEnd: new Date('2026-07-01T00:00:00Z'),
      manualExtensionDays: 0,
      plan: { name: 'Starter', priceMonthly: 79, priceYearly: 790 },
      addons: [],
      ...over,
    };
  }
  const addon = {
    id: 'a',
    name: 'Seguros',
    priceMonthly: 6,
    quantity: 1,
    billingMode: 'manual',
    nextChargeAt: new Date('2026-03-01T00:00:00Z'),
    suspendedAt: new Date('2026-04-15T00:00:00Z'),
    isSystem: false,
  };

  it('suspendido: debe los meses hasta la suspensión y no sigue sumando', () => {
    const due = computeSubscriptionDue(input({ addons: [addon] }), now, withVat);
    expect(due.addons).toHaveLength(1);
    expect(due.addons[0]).toMatchObject({ frozen: true, cancelled: false });
    // Marzo y abril (empezado antes de suspenderlo), no mayo ni junio.
    expect(due.addons[0]?.overdue?.periods).toBe(2);
    expect(due.addons[0]?.overdue?.amount).toBe(12);
    expect(due.pendingTotal).toBe(12);
  });

  it('suspendido sin deuda (pagado hasta después): no sale', () => {
    const paid = { ...addon, nextChargeAt: new Date('2026-05-01T00:00:00Z') };
    expect(computeSubscriptionDue(input({ addons: [paid] }), now, withVat).addons).toEqual([]);
  });

  it('cancelado con deuda en SEPA: sale aparte aunque los extras vayan en la cuota', () => {
    const cancelled = { ...addon, cancelledAt: addon.suspendedAt };
    const due = computeSubscriptionDue(
      input({ billingMode: 'sepa', addons: [cancelled, { ...addon, id: 'b', suspendedAt: null }] }),
      now,
      withVat,
    );
    expect(due.addons.map((a) => a.id)).toEqual(['a']);
    expect(due.addons[0]).toMatchObject({ frozen: true, cancelled: true });
    expect(due.addons[0]?.overdue?.amount).toBe(12);
  });

  it('al reactivar: conserva lo que debía y no cobra los meses suspendido', () => {
    const reactivatedAt = new Date('2026-06-20T00:00:00Z');
    const next = reactivationNextCharge(addon, reactivatedAt, true)!;
    // Debe los 2 de antes (marzo y abril, que cubrían hasta el 1 de mayo: 16
    // días sin usar desde la suspensión). Su siguiente mes empieza a los 16
    // días de reactivarlo.
    expect(periodsOwed(next, reactivatedAt, 1, false)).toBe(2);
    expect(addMonthsUtc(next, 2).toISOString()).toBe('2026-07-06T00:00:00.000Z');
  });

  it('suspender y reactivar el mismo mes no cobra ese mes dos veces', () => {
    const assigned = new Date('2026-06-15T10:00:00Z');
    const row = { nextChargeAt: assigned, suspendedAt: new Date('2026-06-15T10:05:00Z') };
    const at = new Date('2026-06-15T10:10:00Z');
    const next = reactivationNextCharge(row, at, true)!;
    expect(periodsOwed(next, at, 1, false)).toBe(1);
  });

  it('al reactivar uno pagado por adelantado: se le respetan esos días', () => {
    const paid = { nextChargeAt: new Date('2026-04-25T00:00:00Z'), suspendedAt: addon.suspendedAt };
    const at = new Date('2026-06-20T00:00:00Z');
    const next = reactivationNextCharge(paid, at, true)!;
    expect(next.toISOString()).toBe('2026-06-30T00:00:00.000Z');
  });

  it('al reactivar sin fecha: hoy, o sin fecha si aún no paga el plan', () => {
    const at = new Date('2026-06-20T00:00:00Z');
    expect(reactivationNextCharge({ nextChargeAt: null, suspendedAt: at }, at, true)).toEqual(at);
    expect(reactivationNextCharge({ nextChargeAt: null, suspendedAt: at }, at, false)).toBeNull();
  });
});
