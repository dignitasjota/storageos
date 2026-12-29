import {
  invoiceBreakdown,
  invoiceDocTitle,
  paymentLines,
  renderInvoiceHtml,
} from '../invoice-pdf-template';

import type { InvoiceDto } from '@storageos/shared';

function invoice(overrides: Partial<InvoiceDto> = {}): InvoiceDto {
  return {
    id: 'inv-1',
    invoiceNumber: 'FA/2026/00007',
    seriesId: 's',
    seriesCode: 'A',
    sequenceNumber: 7,
    customerId: 'c-1',
    customerName: 'Ana García',
    customerEmail: 'ana@example.com',
    contractId: null,
    contractNumber: null,
    unitId: null,
    unitCode: null,
    facilityId: null,
    facilityName: null,
    offlinePaymentMethod: null,
    status: 'issued',
    invoiceType: 'F1',
    kind: 'invoice',
    legacy: null,
    dunningPaused: false,
    bundledWithInvoiceId: null,
    bundledDeposit: null,
    issueOnPayment: false,
    rectifiesInvoiceId: null,
    rectifiesInvoiceNumber: null,
    rectifiesInvoiceDate: null,
    rectifiedBy: [],
    rectificationReason: null,
    lateFeeForInvoiceId: null,
    lateFeeInvoiceId: null,
    correctionMethod: null,
    issueDate: '2026-11-07',
    dueDate: '2026-11-22',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    subtotal: 150,
    taxAmount: 21,
    total: 171,
    amountPaid: 50,
    amountRefunded: 0,
    ownerId: null,
    ownerName: null,
    withholdingPct: 0,
    withholdingAmount: 0,
    amountDue: 171,
    amountPending: 121,
    amountCompensated: 0,
    amountOverpaid: 0,
    currency: 'EUR',
    hasPdf: false,
    internalNotes: null,
    simplifiedJustification: null,
    notes: null,
    hash: 'abc',
    previousHash: null,
    qrCodeUrl: null,
    verifactuMode: 'verifactu',
    aeatSentAt: null,
    aeatStatus: null,
    aeatCsv: null,
    aeatMessage: null,
    holdedDocumentId: null,
    issuedBy: 'app',
    paidAt: null,
    cancelledAt: null,
    voidedAt: null,
    voidReason: null,
    items: [
      {
        id: 'l1',
        description: 'Alquiler <T12>',
        quantity: 1,
        unitPrice: 100,
        taxRate: 21,
        taxCategory: 'S1',
        taxAmount: 21,
        total: 121,
        relatedContractId: null,
        relatedUnitId: null,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        position: 0,
      },
      {
        id: 'l2',
        description: 'Recargo por mora',
        quantity: 1,
        unitPrice: 50,
        taxRate: 0,
        taxCategory: 'N1',
        taxAmount: 0,
        total: 50,
        relatedContractId: null,
        relatedUnitId: null,
        periodStart: null,
        periodEnd: null,
        position: 1,
      },
    ],
    createdAt: '2026-11-07T10:00:00Z',
    updatedAt: '2026-11-07T10:00:00Z',
    ...overrides,
  };
}

const issuer = {
  name: 'Trasteros García',
  legalName: 'Trasteros García SL',
  taxId: 'B12345674',
  country: 'ES',
  billingEmail: 'hola@garcia.test',
  address: 'Calle Mayor 1, 28001 Madrid',
};

describe('PDF de la factura', () => {
  it('pone el título según lo que es', () => {
    expect(invoiceDocTitle({ kind: 'invoice', invoiceType: 'F1' })).toBe('Factura');
    expect(invoiceDocTitle({ kind: 'invoice', invoiceType: 'F2' })).toBe('Factura simplificada');
    expect(invoiceDocTitle({ kind: 'invoice', invoiceType: 'R4' })).toBe('Factura rectificativa');
    expect(invoiceDocTitle({ kind: 'deposit_receipt', invoiceType: 'F1' })).toBe(
      'Justificante de fianza',
    );
  });

  it('separa lo que lleva IVA de lo no sujeto', () => {
    const b = invoiceBreakdown(invoice().items);
    expect(b.taxed).toEqual([{ rate: 21, base: 100, tax: 21 }]);
    expect(b.notSubject).toBe(50);
    expect(b.exempt).toBe(0);
  });

  it('el QR va al principio, con «QR tributario:» encima y la frase debajo', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({ qrCodeUrl: 'data:image/png;base64,QR', aeatCsv: 'A-1' }),
      issuer,
      customer: null,
    });
    const label = html.indexOf('QR tributario:');
    const img = html.indexOf('data:image/png;base64,QR');
    const legend = html.indexOf('Factura verificable en la sede electrónica de la AEAT');
    expect(label).toBeGreaterThan(-1);
    expect(label).toBeLessThan(img);
    expect(img).toBeLessThan(legend);
    // Antes del contenido de la factura (emisor, cliente, líneas).
    expect(legend).toBeLessThan(html.indexOf('Emisor'));
    expect(html).toContain('<header class="with-qr">');
    expect(html).toContain('CSV de la AEAT: A-1');
  });

  it('sin Veri*Factu: ni QR, ni la frase, ni la huella', () => {
    const plain = renderInvoiceHtml({
      invoice: invoice({ hash: null, qrCodeUrl: null }),
      issuer,
      customer: null,
    });
    expect(plain).not.toContain('QR tributario');
    expect(plain).not.toContain('verificable');
    expect(plain).not.toContain('Huella');
    expect(plain).toContain('<header>');
    // Un QR que no es una imagen PNG en línea no se pinta.
    const bad = renderInvoiceHtml({
      invoice: invoice({ qrCodeUrl: 'https://evil.test/qr.png' }),
      issuer,
      customer: null,
    });
    expect(bad).not.toContain('evil.test');
    expect(bad).not.toContain('QR tributario');
  });

  it('sin cobros ni forma de pago no dice lo que falta', () => {
    const html = renderInvoiceHtml({ invoice: invoice(), issuer, customer: null });
    expect(html).not.toContain('Pendiente');
    expect(html).not.toContain('Pagado');
    expect(html).toContain('Base imponible 21 %');
    expect(html).toContain('No sujeto');
    expect(html).toContain('07/11/2026');
    expect(html).toContain('Del 01/11/2026 al 30/11/2026');
    expect(html).toContain('Cliente no identificado');
    // Escapa lo que escribe el negocio.
    expect(html).toContain('Alquiler &lt;T12&gt;');
  });

  it('en una rectificativa dice a qué factura rectifica y por qué', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({
        invoiceNumber: 'FR/2026/00002',
        invoiceType: 'R4',
        rectifiesInvoiceId: 'orig',
        rectifiesInvoiceNumber: 'FA/2026/00001',
        rectifiesInvoiceDate: '2026-10-01',
        rectificationReason: 'Importe equivocado',
        correctionMethod: 'by_differences',
        total: -121,
      }),
      issuer,
      customer: null,
    });
    expect(html).toContain('<h1>Factura rectificativa</h1>');
    expect(html).toContain('Rectifica la factura FA/2026/00001 de 01/10/2026');
    expect(html).toContain('Motivo: Importe equivocado');
    expect(html).toContain('por diferencias');
    expect(html).not.toContain('Vencimiento');
  });

  it('quita la justificación de la simplificada de las notas', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({ invoiceType: 'F2', notes: '[F2:other] Venta en mostrador' }),
      issuer,
      customer: null,
    });
    expect(html).toContain('<h1>Factura simplificada</h1>');
    expect(html).toContain('Venta en mostrador');
    expect(html).not.toContain('[F2:');
  });

  it('saldo anterior anulado en parte: dice cuánto ya no se debe y no enseña las notas internas', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({
        kind: 'legacy_balance',
        status: 'paid',
        voidedAt: '2026-12-01T10:00:00.000Z',
        amountCompensated: 60,
        internalNotes: 'No insistir',
        legacy: { number: 'F-1', issueDate: null, source: null },
      } as Partial<InvoiceDto>),
      issuer,
      customer: null,
    });
    expect(html).toContain('ANULADO');
    expect(html).toContain('Se anularon 60,00');
    expect(html).not.toContain('No insistir');
  });

  it('pagada: sello con el día y la forma, sin la caja de cómo pagar', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({ status: 'paid', amountPaid: 171, amountPending: 0 }),
      issuer,
      customer: null,
      payment: { via: 'manual', transferIban: 'ES9121000418450200051332' },
      paid: { at: '2026-11-08', method: 'bank_transfer' },
    });
    expect(html).toContain('PAGADA');
    expect(html).toContain('08/11/2026 · transferencia');
    expect(html).not.toContain('Forma de pago');
  });

  it('anulada por error: sello «ANULADA» y sin vencimiento ni forma de pago', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({
        status: 'cancelled',
        voidedAt: '2026-11-08T10:00:00.000Z',
        voidReason: 'Factura de prueba',
      }),
      issuer,
      customer: null,
      payment: { via: 'manual', transferIban: 'ES9121000418450200051332' },
    });
    expect(html).toContain('ANULADA');
    expect(html).toContain('08/11/2026 · emitida por error');
    expect(html).not.toContain('Vencimiento:');
    expect(html).not.toContain('Forma de pago');
    expect(html).not.toContain('PAGADA');
  });

  it('pendiente: dice cómo pagarla', () => {
    const html = renderInvoiceHtml({
      invoice: invoice(),
      issuer,
      customer: null,
      payment: { via: 'manual', transferIban: 'ES9121000418450200051332' },
    });
    expect(html).toContain('Forma de pago');
    expect(html).toContain('ES91 2100 0418 4502 0005 1332');
    expect(html).toContain('indicando FA/2026/00007');
    expect(html).not.toContain('PAGADA');
    // Anulada o rectificativa: no se paga.
    const cancelled = renderInvoiceHtml({
      invoice: invoice({ status: 'rectified' }),
      issuer,
      customer: null,
      payment: { via: 'manual', transferIban: null },
    });
    expect(cancelled).not.toContain('Forma de pago');
  });

  it('las frases de cada forma de pago', () => {
    expect(paymentLines({ via: 'auto_card', brand: 'Visa', last4: '4242' }, 'F1')).toEqual([
      'Se cobrará automáticamente en la tarjeta Visa terminada en 4242.',
    ]);
    expect(paymentLines({ via: 'auto_debit', last4: '1332' }, 'F1')).toEqual([
      'Se cargará por domiciliación en la cuenta terminada en 1332.',
    ]);
    expect(paymentLines({ via: 'sepa_remittance', last4: '0001' }, 'F1')).toEqual([
      'Se cobrará por domiciliación en la cuenta terminada en 0001.',
    ]);
    expect(paymentLines({ via: 'manual', transferIban: null }, 'F1')).toEqual([
      'Puedes pagarla desde tu área de clientes.',
    ]);
  });

  it('el logo solo como imagen incrustada y el color solo en #rrggbb', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const ok = renderInvoiceHtml({
      invoice: invoice(),
      issuer,
      customer: null,
      logo: png,
      brandColor: '#1E3A8A',
    });
    expect(ok).toContain(`<img class="logo" src="${png}"`);
    expect(ok).toContain('#1E3A8A');
    const bad = renderInvoiceHtml({
      invoice: invoice(),
      issuer,
      customer: null,
      logo: 'https://evil.test/x.png',
      brandColor: 'red;}</style><script>',
    });
    expect(bad).not.toContain('<img class="logo"');
    expect(bad).not.toContain('evil.test');
    expect(bad).not.toContain('<script>');
  });

  it('primer pago sin emitir: sin número, con la fianza, el total y el plazo', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({
        status: 'draft',
        issueOnPayment: true,
        invoiceNumber: 'DRAFT-1763300000000-ab12',
        issueDate: null as unknown as string,
        hash: null,
        dueDate: null,
      }),
      issuer,
      customer: null,
      pending: { deadline: '19/11/2026 a las 15:30', deposit: 40, total: 211 },
    });
    expect(html).toContain('<h1>Primer pago</h1>');
    expect(html).toContain('<title>Primer pago</title>');
    expect(html).not.toContain('DRAFT-');
    expect(html).not.toContain('Fecha de emisión');
    expect(html).toContain('Sin número: la factura se emite cuando se paga.');
    expect(html).toContain('Pagar antes del <strong>19/11/2026 a las 15:30</strong>');
    expect(html).toContain('PENDIENTE DE PAGO');
    expect(html).toMatch(/Fianza \(sin IVA\)<\/span><span class="num">40,00\s€/);
    expect(html).toMatch(/Total a pagar<\/span><span class="num">211,00\s€/);
    expect(html).toContain('Esto no es una factura');
    expect(html).toContain('y el justificante de la fianza');
    expect(html).not.toContain('Huella del registro');
  });

  it('primer pago sin fianza: el total a pagar es el de la factura', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({ status: 'draft', issueOnPayment: true, hash: null }),
      issuer,
      customer: null,
      pending: { deadline: null, deposit: 0, total: 171 },
    });
    expect(html).toMatch(/Total a pagar<\/span><span class="num">171,00\s€/);
    expect(html).not.toContain('Fianza (sin IVA)');
    expect(html).not.toContain('Pagar antes del');
    expect(html).not.toContain('justificante de la fianza');
  });
});

describe('renderInvoiceHtml (saldo del sistema anterior)', () => {
  const issuer = { name: 'Trasteros Demo', legalName: 'Trasteros Demo SL', taxId: 'B12345674' };

  it('es un «Recibo pendiente» de la factura original, sin IVA desglosado ni QR', () => {
    const html = renderInvoiceHtml({
      invoice: invoice({
        kind: 'legacy_balance',
        invoiceNumber: 'SA-F-2024-0153',
        legacy: {
          number: 'F-2024-0153',
          issueDate: '2024-11-01',
          source: 'SpaceManager',
          importId: null,
        },
        hash: null,
        qrCodeUrl: null,
        items: [
          {
            id: 'i',
            description: 'Alquiler noviembre 2024',
            quantity: 1,
            unitPrice: 60.5,
            taxRate: 0,
            taxCategory: 'N1',
            taxAmount: 0,
            total: 60.5,
            periodStart: null,
            periodEnd: null,
          } as never,
        ],
        total: 60.5,
        subtotal: 60.5,
        taxAmount: 0,
      }),
      issuer: issuer as never,
      customer: null,
    });
    expect(invoiceDocTitle({ kind: 'legacy_balance', invoiceType: 'F1' })).toBe('Recibo pendiente');
    expect(html).toContain('Recibo pendiente');
    expect(html).toContain('Factura n.º <strong>F-2024-0153</strong> del sistema anterior');
    expect(html).toContain('(SpaceManager)');
    expect(html).toContain('01/11/2024');
    expect(html).toContain('Esto no es una factura');
    expect(html).toContain('Pendiente (IVA incluido)');
    expect(html).not.toContain('No sujeto');
    expect(html).not.toContain('Base imponible');
    expect(html).not.toContain('QR tributario');
  });
});
