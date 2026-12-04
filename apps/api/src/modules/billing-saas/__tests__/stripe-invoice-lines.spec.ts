import { buildStripeInvoiceLines, splitGrossCents } from '../stripe-invoice-lines';

const plans = new Map([['price_pro', 'Pro']]);
const addons = new Map([['price_cam', 'Cámaras']]);
const base = {
  taxRate: 21,
  planByPrice: plans,
  addonByPrice: addons,
  fallbackDescription: 'Suscripción a TrasterOS',
};

describe('líneas de una factura de Stripe', () => {
  it('base + IVA = total, al céntimo', () => {
    for (const cents of [4900, 2400, 149000, 7900, 1]) {
      const { baseCents, taxCents } = splitGrossCents(cents, 21);
      expect(baseCents + taxCents).toBe(cents);
    }
  });

  it('con cupón: las líneas llevan el descuento y suman lo cobrado', () => {
    // Plan de 100 € con un cupón del 20 %: Stripe cobra 80 €.
    const lines = buildStripeInvoiceLines({
      ...base,
      lines: [
        {
          amount: 10000,
          quantity: 1,
          description: '1 × Pro (at €100.00 / month)',
          discount_amounts: [{ amount: 2000 }],
          pricing: { price_details: { price: 'price_pro' } },
        },
      ],
      invoiceTotalCents: 8000,
      totalExcludingTaxCents: 8000,
    })!;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'plan',
      description: 'Suscripción a TrasterOS, plan Pro',
      total: 80,
    });
    expect(lines[0]!.baseAmount + lines[0]!.taxAmount).toBe(80);
  });

  it('precios +IVA: se escalan a lo cobrado y se reconoce la proración nueva', () => {
    const lines = buildStripeInvoiceLines({
      ...base,
      lines: [
        { amount: 14900, quantity: 1, pricing: { price_details: { price: 'price_pro' } } },
        { amount: 2400, quantity: 1, pricing: { price_details: { price: 'price_cam' } } },
        {
          amount: -2633,
          quantity: 1,
          parent: {
            type: 'subscription_item_details',
            subscription_item_details: { proration: true },
          },
          pricing: { price_details: { price: 'price_pro' } },
        },
      ],
      invoiceTotalCents: Math.round((14900 + 2400 - 2633) * 1.21),
      totalExcludingTaxCents: 14900 + 2400 - 2633,
    })!;
    expect(lines.map((l) => l.kind)).toEqual(['plan', 'addon', 'adjustment']);
    expect(lines[2]!.description).toMatch(/^Ajuste por cambio de plan/);
    const sum = lines.reduce((s, l) => s + Math.round(l.total * 100), 0);
    expect(sum).toBe(Math.round((14900 + 2400 - 2633) * 1.21));
  });

  it('si no cuadran con lo cobrado, devuelve null (una sola línea)', () => {
    expect(
      buildStripeInvoiceLines({
        ...base,
        lines: [{ amount: 10000, quantity: 1 }],
        invoiceTotalCents: 5000,
        totalExcludingTaxCents: 5000,
      }),
    ).toBeNull();
  });

  it('extra con el Price anterior: se reconoce por su producto, no sale como el plan', () => {
    const lines = buildStripeInvoiceLines({
      ...base,
      addonByProduct: new Map([['prod_cam', 'Cámaras']]),
      lines: [
        { amount: 14900, quantity: 1, pricing: { price_details: { price: 'price_pro' } } },
        {
          amount: 1500,
          quantity: 1,
          pricing: { price_details: { price: 'price_cam_viejo', product: 'prod_cam' } },
        },
      ],
      invoiceTotalCents: 16400,
      totalExcludingTaxCents: 16400,
    })!;
    expect(lines[1]).toMatchObject({ kind: 'addon', description: 'Extra de TrasterOS: Cámaras' });
  });
});
