/** Recibo de un cobro (no es una factura). HTML para el PDF. */
export interface PaymentReceiptData {
  locale: 'es' | 'en';
  businessName: string;
  businessTaxId: string | null;
  businessAddress: string | null;
  customerName: string;
  customerTaxId: string | null;
  invoiceNumber: string | null;
  paidOn: string;
  method: string;
  amount: string;
  refunded: string | null;
}

const esc = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPaymentReceiptHtml(d: PaymentReceiptData): string {
  const t =
    d.locale === 'en'
      ? {
          title: 'Payment receipt',
          from: 'Received by',
          to: 'Paid by',
          invoice: 'Invoice',
          date: 'Payment date',
          method: 'Payment method',
          amount: 'Amount',
          refunded: 'Refunded',
          note: 'This receipt confirms the payment. It is not an invoice.',
        }
      : {
          title: 'Recibo de pago',
          from: 'Cobrado por',
          to: 'Pagado por',
          invoice: 'Factura',
          date: 'Fecha del cobro',
          method: 'Forma de pago',
          amount: 'Importe',
          refunded: 'Devuelto',
          note: 'Este recibo justifica el pago. No es una factura.',
        };
  const party = (label: string, lines: (string | null)[]) =>
    `<div><p class="label">${label}</p>${lines
      .filter((l): l is string => !!l)
      .map((l) => `<p>${esc(l)}</p>`)
      .join('')}</div>`;
  const row = (label: string, value: string) =>
    `<tr><td class="label">${label}</td><td>${esc(value)}</td></tr>`;
  return `<!doctype html><html lang="${d.locale}"><head><meta charset="utf-8"><style>
    body{font-family:Arial,Helvetica,sans-serif;color:#0f172a;font-size:12px;margin:0}
    h1{font-size:18px;margin:0 0 16px}
    p{margin:2px 0}
    .label{color:#64748b}
    .parties{display:flex;gap:32px;margin-bottom:20px}
    table{width:100%;border-collapse:collapse}
    td{padding:6px 0;border-bottom:1px solid #e2e8f0}
    td+td{text-align:right}
    .note{margin-top:20px;color:#64748b}
  </style></head><body>
    <h1>${t.title}</h1>
    <div class="parties">
      ${party(t.from, [d.businessName, d.businessTaxId, d.businessAddress])}
      ${party(t.to, [d.customerName, d.customerTaxId])}
    </div>
    <table>
      ${d.invoiceNumber ? row(t.invoice, d.invoiceNumber) : ''}
      ${row(t.date, d.paidOn)}
      ${row(t.method, d.method)}
      ${row(t.amount, d.amount)}
      ${d.refunded ? row(t.refunded, d.refunded) : ''}
    </table>
    <p class="note">${t.note}</p>
  </body></html>`;
}
