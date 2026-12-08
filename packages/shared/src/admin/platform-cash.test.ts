import { describe, expect, it } from 'vitest';

import { summarizePlatformCash } from './platform-cash';

describe('summarizePlatformCash', () => {
  it('cobrado bruto menos lo devuelto, también por forma de cobro', () => {
    const r = summarizePlatformCash([
      { kind: 'paid', method: 'stripe', amount: 60.5 },
      { kind: 'paid', method: 'sepa', amount: 79 },
      { kind: 'paid', method: 'manual', amount: 30 },
      // Devolución de un cobro con tarjeta de otro mes.
      { kind: 'refunded', method: 'stripe', amount: 20 },
      // Adeudo SEPA devuelto.
      { kind: 'refunded', method: 'sepa', amount: 79 },
    ]);
    expect(r.gross).toBe(169.5);
    expect(r.refunded).toBe(99);
    expect(r.net).toBe(70.5);
    expect(r.paidCount).toBe(3);
    expect(r.refundedCount).toBe(2);
    expect(r.byMethod.stripe).toEqual({
      gross: 60.5,
      refunded: 20,
      net: 40.5,
      paidCount: 1,
      refundedCount: 1,
    });
    expect(r.byMethod.sepa.net).toBe(0);
    expect(r.byMethod.redsys).toEqual({
      gross: 0,
      refunded: 0,
      net: 0,
      paidCount: 0,
      refundedCount: 0,
    });
    const sumNet = Object.values(r.byMethod).reduce((s, m) => s + m.net, 0);
    expect(Math.round(sumNet * 100) / 100).toBe(r.net);
  });

  it('una devolución sin cobros en el periodo deja el neto en negativo', () => {
    const r = summarizePlatformCash([{ kind: 'refunded', method: 'sepa', amount: 79 }]);
    expect(r).toMatchObject({ gross: 0, refunded: 79, net: -79 });
  });

  it('quita el IVA con la conversión', () => {
    const r = summarizePlatformCash(
      [
        { kind: 'paid', method: 'redsys', amount: 121 },
        { kind: 'refunded', method: 'redsys', amount: 12.1 },
      ],
      (n) => n / 1.21,
    );
    expect(r).toMatchObject({ gross: 100, refunded: 10, net: 90 });
  });
});
