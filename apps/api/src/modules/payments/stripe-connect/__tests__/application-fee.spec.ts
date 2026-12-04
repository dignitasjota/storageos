import { applicationFeeCents, applicationFeeRefundCents } from '../application-fee';

describe('Comisión de la plataforma (Stripe Connect)', () => {
  it('se calcula sobre el importe y se redondea al céntimo', () => {
    expect(applicationFeeCents(12100, 2)).toBe(242);
    expect(applicationFeeCents(12345, 2.5)).toBe(309);
    expect(applicationFeeCents(10000, 0)).toBe(0);
  });

  it('un reembolso devuelve la parte proporcional de la comisión del pago', () => {
    // Cobro de 121 € con 2,42 € de comisión: se devuelve la mitad.
    expect(
      applicationFeeRefundCents({
        feeCents: 242,
        feeRefundedCents: 0,
        amountCents: 12100,
        refundedAfterCents: 6050,
      }),
    ).toBe(121);
  });

  it('un reembolso total devuelve la comisión entera aunque haya redondeos', () => {
    // 1 € y 2 € de un cobro de 3 € con 0,07 € de comisión.
    const first = applicationFeeRefundCents({
      feeCents: 7,
      feeRefundedCents: 0,
      amountCents: 300,
      refundedAfterCents: 100,
    });
    const second = applicationFeeRefundCents({
      feeCents: 7,
      feeRefundedCents: first,
      amountCents: 300,
      refundedAfterCents: 300,
    });
    expect(first).toBe(2);
    expect(first + second).toBe(7);
  });

  it('el pago de la fianza (sin comisión) no devuelve nada', () => {
    expect(
      applicationFeeRefundCents({
        feeCents: 0,
        feeRefundedCents: 0,
        amountCents: 10000,
        refundedAfterCents: 10000,
      }),
    ).toBe(0);
  });

  it('nunca devuelve más de lo cobrado ni importes negativos', () => {
    expect(
      applicationFeeRefundCents({
        feeCents: 242,
        feeRefundedCents: 242,
        amountCents: 12100,
        refundedAfterCents: 20000,
      }),
    ).toBe(0);
    expect(
      applicationFeeRefundCents({
        feeCents: 242,
        feeRefundedCents: 200,
        amountCents: 12100,
        refundedAfterCents: 6050,
      }),
    ).toBe(0);
  });
});
