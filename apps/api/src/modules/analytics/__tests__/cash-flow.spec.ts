import { dateRefunds } from '../cash-flow';

const day = (d: number) => new Date(Date.UTC(2026, 0, d));
const payment = (id: string, refundedCents: number, invoiceId: string | null = 'inv') => ({
  id,
  invoiceId,
  refundedCents,
  fallbackAt: day(20),
});
const record = (paymentId: string | null, cents: number, at: Date) => ({
  invoiceId: 'inv',
  paymentId,
  cents,
  at,
});

describe('dateRefunds', () => {
  it('cada devolución parcial lleva su fecha', () => {
    const result = dateRefunds(
      [payment('a', 5100)],
      [record('a', 2100, day(1)), record('a', 3000, day(20))],
    );
    expect(result.get('a')).toEqual([
      { at: day(1), cents: 2100 },
      { at: day(20), cents: 3000 },
    ]);
  });

  it('una devolución repartida entre varios cobros tiene una sola constancia', () => {
    const result = dateRefunds(
      [payment('a', 1000), payment('b', 500)],
      [record('a', 1500, day(2))],
    );
    expect(result.get('a')).toEqual([{ at: day(2), cents: 1000 }]);
    expect(result.get('b')).toEqual([{ at: day(2), cents: 500 }]);
  });

  it('lo que no tiene constancia lleva la fecha del pago y nunca suma de más', () => {
    const result = dateRefunds(
      [payment('a', 800), payment('solo', 300, null)],
      [record('a', 500, day(3)), record('a', 900, day(4))],
    );
    expect(result.get('a')).toEqual([
      { at: day(3), cents: 500 },
      { at: day(4), cents: 300 },
    ]);
    expect(result.get('solo')).toEqual([{ at: day(20), cents: 300 }]);
  });
});
