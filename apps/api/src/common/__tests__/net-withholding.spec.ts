import { netWithholding, type WithholdingDoc } from '../net-withholding';

const line = (base: number, taxCategory = 'S1') => {
  const taxAmount = taxCategory === 'S1' ? Math.round(base * 21) / 100 : 0;
  return { taxCategory, taxAmount, total: base + taxAmount };
};
const doc = (d: Partial<WithholdingDoc>): WithholdingDoc => ({
  withholdingAmount: 0,
  correctionMethod: null,
  items: [],
  rectifiesInvoice: null,
  ...d,
});
/** 100 € de alquiler al 19 % y 50 € de fianza, que no lleva retención. */
const original = {
  withholdingAmount: 19,
  withholdingPct: 19,
  items: [line(100), line(50, 'N1')],
};

describe('netWithholding', () => {
  it('una factura normal cuenta lo suyo, sin la fianza en la base', () => {
    expect(netWithholding(doc(original))).toEqual({ base: 100, amount: 19 });
  });

  it('una sustitutiva cuenta la diferencia, también si ya no lleva retención', () => {
    const sub = { correctionMethod: 'by_substitution', rectifiesInvoice: original };
    expect(netWithholding(doc({ ...sub, items: [line(150)], withholdingAmount: 28.5 }))).toEqual({
      base: 50,
      amount: 9.5,
    });
    expect(netWithholding(doc({ ...sub, items: [line(100)] }))).toEqual({
      base: -100,
      amount: -19,
    });
  });

  it('un abono resta la retención de la base que abona', () => {
    const credit = { correctionMethod: 'by_differences', rectifiesInvoice: original };
    expect(netWithholding(doc({ ...credit, items: [line(-100), line(-50, 'N1')] }))).toEqual({
      base: -100,
      amount: -19,
    });
    expect(netWithholding(doc({ ...credit, items: [line(-40)] }))).toEqual({
      base: -40,
      amount: -7.6,
    });
    // Abonar solo la fianza no toca la retención.
    expect(netWithholding(doc({ ...credit, items: [line(-50, 'N1')] }))).toEqual({
      base: 0,
      amount: 0,
    });
    // Una diferencia al alza se emite sin retención.
    expect(netWithholding(doc({ ...credit, items: [line(20)] }))).toEqual({ base: 0, amount: 0 });
  });

  it('el abono total resta lo mismo que se retuvo, sin céntimos sueltos', () => {
    // 50,50 € al 19 % = 9,595 € → 9,60 €.
    const odd = { withholdingAmount: 9.6, withholdingPct: 19, items: [line(50.5)] };
    expect(
      netWithholding(
        doc({ correctionMethod: 'by_differences', rectifiesInvoice: odd, items: [line(-50.5)] }),
      ).amount,
    ).toBe(-9.6);
  });

  it('un abono de una factura sin retención no resta nada', () => {
    expect(
      netWithholding(
        doc({
          correctionMethod: 'by_differences',
          rectifiesInvoice: { withholdingAmount: 0, withholdingPct: 0, items: [line(100)] },
          items: [line(-100)],
        }),
      ),
    ).toEqual({ base: 0, amount: 0 });
  });
});
