import { renderPaymentReceiptHtml } from '../portal-receipt-template';

describe('renderPaymentReceiptHtml', () => {
  const base = {
    locale: 'es' as const,
    businessName: 'Trasteros <García>',
    businessTaxId: 'B12345674',
    businessAddress: null,
    customerName: 'Ana "La" López',
    customerTaxId: null,
    invoiceNumber: 'FA/2026/00001',
    paidOn: '3 de diciembre de 2026',
    method: 'Tarjeta',
    amount: '121,00 €',
    refunded: null,
  };

  it('escapa los datos y dice que no es una factura', () => {
    const html = renderPaymentReceiptHtml(base);
    expect(html).toContain('Trasteros &lt;García&gt;');
    expect(html).toContain('Ana &quot;La&quot; López');
    expect(html).toContain('No es una factura');
    expect(html).not.toContain('Devuelto');
  });

  it('en inglés y con devolución', () => {
    const html = renderPaymentReceiptHtml({ ...base, locale: 'en', refunded: '€10.00' });
    expect(html).toContain('Payment receipt');
    expect(html).toContain('Refunded');
  });
});
