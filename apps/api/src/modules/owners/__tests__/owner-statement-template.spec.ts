import {
  ownerStatementLines,
  renderOwnerStatementHtml,
  type OwnerStatementPdfData,
} from '../owner-statement-template';

import type { OwnerStatementDto } from '@storageos/shared';

const statement = (over: Partial<OwnerStatementDto> = {}): OwnerStatementDto => ({
  id: 's1',
  ownerId: 'o1',
  ownerName: 'Pérez & <Hijos> SL',
  ownerTaxId: 'B12345674',
  ownerIbanLast4: '1332',
  periodStart: '2026-10-01',
  periodEnd: '2026-10-31',
  collected: 1000,
  refunded: 20,
  feeType: 'percentage',
  feeValue: 8,
  feeBase: 78.4,
  feeVat: 16.46,
  expenses: 100,
  withholding: 50,
  net: 785.14,
  pending: 121,
  payments: [
    {
      date: '2026-10-03',
      invoiceNumber: 'P1-2026-0001',
      customerName: 'Ana <script>',
      unitCode: 'A-01',
      amount: 1000,
      refunded: 20,
    },
  ],
  expenseLines: [
    { date: '2026-10-10', description: 'Limpieza', facilityName: 'Norte', amount: 100 },
  ],
  sentAt: null,
  sentTo: null,
  feeInvoice: { id: 'i1', invoiceNumber: 'FA-2026-0042', total: 94.86, status: 'paid' },
  ...over,
});

const data = (s: OwnerStatementDto, draft = false): OwnerStatementPdfData => ({
  brand: {
    name: 'Gestiones García',
    legalName: 'Gestiones García SL',
    taxId: 'B76543210',
    address: 'C/ Mayor 1, 46001 Valencia',
    color: '#ff6600',
    logoDataUri: null,
  },
  statement: s,
  generatedAtLabel: '1 de noviembre de 2026',
  draft,
});

describe('liquidación al propietario en PDF', () => {
  it('desglosa lo cobrado, devuelto, honorarios con IVA, gastos y lo que se transfiere', () => {
    const lines = ownerStatementLines(statement());
    expect(lines.map((l) => l.amount)).toEqual([1000, -20, -78.4, -16.46, -100, 785.14]);
    expect(lines[2]?.label).toBe('Honorarios de administración (8 % de lo cobrado)');
    expect(lines.at(-1)?.total).toBe(true);
    // Sin devoluciones ni gastos, esas líneas no salen.
    const plain = ownerStatementLines(statement({ refunded: 0, expenses: 0, feeType: 'fixed' }));
    expect(plain.map((l) => l.label)).toEqual([
      'Cobrado de tus contratos',
      'Honorarios de administración (cuota fija)',
      'IVA de los honorarios (21 %)',
      'A transferir',
    ]);
  });

  it('escapa los datos y pone la marca, las partes, lo informativo y el detalle', () => {
    const html = renderOwnerStatementHtml(data(statement()));
    expect(html).toContain('Pérez &amp; &lt;Hijos&gt; SL');
    expect(html).not.toContain('<script>');
    expect(html).toContain('Ana &lt;script&gt;');
    expect(html).toContain('#ff6600');
    expect(html).toContain('Gestiones García SL');
    expect(html).toContain('NIF B76543210');
    expect(html).toContain('Cuenta terminada en 1332');
    expect(html).toContain('01/10/2026 – 31/10/2026');
    expect(html).toContain('785,14');
    expect(html).toContain('IRPF retenido');
    expect(html).toContain('Pendiente de cobro');
    expect(html).toContain('FA-2026-0042');
    expect(html).toContain('P1-2026-0001');
    expect(html).toContain('Limpieza');
    expect(html).not.toContain('Vista previa');
  });

  it('marca la vista previa y avisa cuando no hay cobros ni gastos', () => {
    const html = renderOwnerStatementHtml(
      data(
        statement({ id: null, payments: [], expenseLines: [], feeInvoice: null, pending: 0 }),
        true,
      ),
    );
    expect(html).toContain('Vista previa');
    expect(html).toContain('Sin cobros en el periodo.');
    expect(html).toContain('Sin gastos en el periodo.');
    expect(html).not.toContain('Factura de los honorarios');
  });
});
