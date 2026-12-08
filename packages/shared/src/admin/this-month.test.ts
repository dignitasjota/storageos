import { describe, expect, it } from 'vitest';

import { summarizeThisMonth, type ThisMonthChargeInput } from './this-month';

const monthStart = new Date('2026-11-30T23:00:00.000Z'); // 1 dic 2026, hora de España
const d = (iso: string) => new Date(iso);

describe('summarizeThisMonth', () => {
  const charges: ThisMonthChargeInput[] = [
    // Cuota prevista para el 20 (pendiente).
    { state: 'scheduled', method: 'manual', tenantId: 'a', amount: 60.5, date: d('2026-12-20') },
    // Adeudo en una remesa sin confirmar.
    { state: 'in_remittance', method: 'sepa', tenantId: 'b', amount: 50, date: d('2026-12-10') },
    // Cobrándose con la tarjeta guardada.
    { state: 'charging', method: 'redsys', tenantId: 'c', amount: 30, date: d('2026-12-08') },
    // Vencido: una cuota de noviembre y otra del 3 de diciembre.
    {
      state: 'overdue',
      method: 'manual',
      tenantId: 'd',
      amount: 200,
      date: d('2026-11-03'),
      parts: [
        { date: d('2026-11-03'), amount: 100 },
        { date: d('2026-12-03'), amount: 100 },
      ],
    },
    // Un extra vencido de octubre (sin partes).
    { state: 'overdue', method: 'manual', tenantId: 'e', amount: 15, date: d('2026-10-05') },
    // Reintento de Redsys de una cuota del 2 de diciembre.
    {
      state: 'retry',
      method: 'redsys',
      tenantId: 'f',
      amount: 40,
      date: d('2026-12-09'),
      parts: [{ date: d('2026-12-02'), amount: 40 }],
    },
    // Baja prevista: no cuenta.
    { state: 'cancelling', method: 'stripe', tenantId: 'g', amount: 99, date: d('2026-12-15') },
  ];

  it('reparte cada cargo y cuadra esperado = cobrado + en curso + pendiente', () => {
    const r = summarizeThisMonth(
      charges,
      [
        { kind: 'paid', method: 'stripe', amount: 120 },
        { kind: 'paid', method: 'manual', amount: 80 },
      ],
      monthStart,
    );
    expect(r.collected).toBe(200);
    expect(r.collectedGross).toBe(200);
    expect(r.refunded).toBe(0);
    expect(r.collectedCount).toBe(2);
    expect(r.inRemittance).toBe(50);
    expect(r.inRemittanceTenants).toBe(1);
    expect(r.charging).toBe(30);
    // 60,50 previsto + 100 vencido del 3 + 40 del reintento.
    expect(r.pending).toBe(200.5);
    expect(r.pendingOverdue).toBe(140);
    expect(r.pendingTenants).toBe(3);
    // 100 de noviembre + 15 de octubre.
    expect(r.overdue).toBe(115);
    expect(r.overdueTenants).toBe(2);
    expect(r.expected).toBe(200 + 50 + 30 + 200.5);
    expect(r.collectedPct).toBeCloseTo((200 / 480.5) * 100, 1);
    const sum = r.byMethod.reduce((s, m) => s + m.expected, 0);
    expect(Math.round(sum * 100) / 100).toBe(r.expected);
    const sepa = r.byMethod.find((m) => m.method === 'sepa')!;
    expect(sepa).toEqual({
      method: 'sepa',
      expected: 50,
      collectedGross: 0,
      refunded: 0,
      collected: 0,
      inProgress: 50,
      pending: 0,
    });
  });

  it('quita el IVA con la conversión', () => {
    const r = summarizeThisMonth(
      [{ state: 'scheduled', method: 'manual', tenantId: 'a', amount: 121, date: d('2026-12-20') }],
      [{ kind: 'paid', method: 'stripe', amount: 121 }],
      monthStart,
      (n) => n / 1.21,
    );
    expect(r.pending).toBe(100);
    expect(r.collected).toBe(100);
    expect(r.expected).toBe(200);
  });

  it('lo devuelto va aparte: resta del neto pero no de lo esperado', () => {
    const r = summarizeThisMonth(
      [{ state: 'scheduled', method: 'sepa', tenantId: 'a', amount: 50, date: d('2026-12-20') }],
      [
        { kind: 'paid', method: 'stripe', amount: 100 },
        // Devolución este mes de un adeudo SEPA cobrado en noviembre.
        { kind: 'refunded', method: 'sepa', amount: 79 },
      ],
      monthStart,
    );
    expect(r.collectedGross).toBe(100);
    expect(r.refunded).toBe(79);
    expect(r.refundedCount).toBe(1);
    expect(r.collected).toBe(21);
    expect(r.collectedCount).toBe(1);
    expect(r.expected).toBe(150);
    expect(r.collectedPct).toBeCloseTo((100 / 150) * 100, 1);
    const sepa = r.byMethod.find((m) => m.method === 'sepa')!;
    expect(sepa.refunded).toBe(79);
    expect(sepa.collected).toBe(-79);
    expect(sepa.expected).toBe(50);
  });

  it('sin nada esperado no da porcentaje', () => {
    const r = summarizeThisMonth([], [], monthStart);
    expect(r.expected).toBe(0);
    expect(r.collectedPct).toBeNull();
    expect(r.byMethod).toHaveLength(4);
  });
});
