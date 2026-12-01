import { OWNER_FEE_VAT_PCT, type OwnerStatementDto } from '@storageos/shared';

import { formatEur } from '../../common/format';

/**
 * Plantilla PURA de la liquidación al propietario en PDF (sin Puppeteer):
 * quién la emite y para quién, el desglose (cobrado, devuelto, honorarios con
 * su IVA, gastos y lo que se le transfiere), lo informativo (IRPF retenido y
 * pendiente de cobro) y el detalle de cobros y gastos. Vive aparte del servicio
 * para probarla sin lanzar el navegador.
 */
export interface OwnerStatementBrand {
  /** Nombre comercial del negocio (administrador). */
  name: string;
  /** Razón social, si es distinta del nombre comercial. */
  legalName: string | null;
  taxId: string | null;
  /** Domicilio fiscal en una línea. */
  address: string | null;
  /** Color de marca ya validado (#rrggbb) o null. */
  color: string | null;
  /** Logo subido, dentro del fichero (`data:`), o null. */
  logoDataUri: string | null;
}

export interface OwnerStatementPdfData {
  brand: OwnerStatementBrand;
  statement: OwnerStatementDto;
  /** «1 de diciembre de 2026» (hora del negocio). */
  generatedAtLabel: string;
  /** True si es una vista previa sin guardar. */
  draft: boolean;
}

function esc(s: string | null | undefined): string {
  return (s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const eur = (n: number) => esc(formatEur(n));
/** 'YYYY-MM-DD' → 'DD/MM/YYYY'. */
export const dayLabel = (d: string) => d.split('-').reverse().join('/');

/** Texto de la línea de honorarios. */
export function ownerFeeLabel(s: Pick<OwnerStatementDto, 'feeType' | 'feeValue'>): string {
  return s.feeType === 'fixed'
    ? 'Honorarios de administración (cuota fija)'
    : `Honorarios de administración (${String(s.feeValue).replace('.', ',')} % de lo cobrado)`;
}

/** Las líneas del desglose, con su signo (también para el Excel). */
export function ownerStatementLines(
  s: OwnerStatementDto,
): Array<{ label: string; amount: number; total?: boolean }> {
  return [
    { label: 'Cobrado de tus contratos', amount: s.collected },
    ...(s.refunded > 0 ? [{ label: 'Devuelto', amount: -s.refunded }] : []),
    { label: ownerFeeLabel(s), amount: -s.feeBase },
    { label: `IVA de los honorarios (${OWNER_FEE_VAT_PCT} %)`, amount: -s.feeVat },
    ...(s.expenses > 0 ? [{ label: 'Gastos de tus locales', amount: -s.expenses }] : []),
    { label: 'A transferir', amount: s.net, total: true },
  ];
}

export function renderOwnerStatementHtml(data: OwnerStatementPdfData): string {
  const s = data.statement;
  const b = data.brand;
  const color = b.color ?? '#1f2937';
  const period = `${dayLabel(s.periodStart)} – ${dayLabel(s.periodEnd)}`;

  const summary = ownerStatementLines(s)
    .map(
      (l) =>
        `<tr class="${l.total ? 'total' : ''}"><td>${esc(l.label)}</td><td class="num">${eur(l.amount)}</td></tr>`,
    )
    .join('');

  const info: string[] = [];
  if (s.withholding > 0) {
    info.push(
      `IRPF retenido por los inquilinos en las facturas del periodo: <strong>${eur(s.withholding)}</strong>. Te llegarán sus certificados de retenciones.`,
    );
  }
  if (s.pending > 0) {
    info.push(`Pendiente de cobro a día de hoy: <strong>${eur(s.pending)}</strong>.`);
  }
  if (s.feeInvoice) {
    info.push(
      `Factura de los honorarios: <strong>${esc(s.feeInvoice.invoiceNumber)}</strong> (${eur(s.feeInvoice.total)}), descontada de esta liquidación.`,
    );
  }

  const payments = s.payments
    .map(
      (p) =>
        `<tr><td>${esc(dayLabel(p.date))}</td><td>${esc(p.invoiceNumber ?? '')}</td><td>${esc(p.customerName)}</td><td>${esc(p.unitCode ?? '')}</td><td class="num">${eur(p.amount)}</td><td class="num">${p.refunded > 0 ? eur(-p.refunded) : ''}</td></tr>`,
    )
    .join('');
  const expenses = s.expenseLines
    .map(
      (e) =>
        `<tr><td>${esc(dayLabel(e.date))}</td><td>${esc(e.description)}</td><td>${esc(e.facilityName ?? '')}</td><td class="num">${eur(e.amount)}</td></tr>`,
    )
    .join('');

  const issuerLines = [
    b.legalName && b.legalName !== b.name ? b.legalName : null,
    b.taxId ? `NIF ${b.taxId}` : null,
    b.address,
  ].filter((x): x is string => !!x);

  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8" /><title>Liquidación ${esc(period)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, 'Helvetica Neue', Arial, sans-serif; color: #111827; font-size: 11px; margin: 0; }
  header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid ${esc(color)}; padding-bottom: 10px; margin-bottom: 14px; }
  header img { max-height: 48px; max-width: 180px; }
  .brand { font-size: 16px; font-weight: 700; color: ${esc(color)}; }
  .muted { color: #6b7280; }
  h1 { font-size: 18px; margin: 0 0 2px; }
  h2 { font-size: 12px; margin: 18px 0 6px; text-transform: uppercase; letter-spacing: .04em; color: #374151; }
  .parties { display: flex; gap: 24px; margin-bottom: 12px; }
  .parties > div { flex: 1; border: 1px solid #e5e7eb; border-radius: 6px; padding: 8px 10px; }
  .parties .label { font-size: 9px; text-transform: uppercase; color: #6b7280; margin-bottom: 2px; }
  table { width: 100%; border-collapse: collapse; }
  td, th { padding: 4px 6px; border-bottom: 1px solid #f3f4f6; text-align: left; vertical-align: top; }
  th { font-size: 9px; text-transform: uppercase; color: #6b7280; border-bottom: 1px solid #e5e7eb; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .summary { max-width: 360px; }
  .summary tr.total td { font-weight: 700; font-size: 13px; border-top: 2px solid #111827; border-bottom: none; }
  .info { margin-top: 10px; padding: 8px 10px; background: #f9fafb; border-radius: 6px; }
  .info p { margin: 2px 0; }
  .draft { display: inline-block; margin-top: 4px; padding: 2px 6px; border: 1px solid #d97706; color: #b45309; border-radius: 4px; font-size: 9px; text-transform: uppercase; }
  footer { margin-top: 20px; font-size: 9px; color: #6b7280; }
</style></head>
<body>
<header>
  <div>${b.logoDataUri ? `<img src="${esc(b.logoDataUri)}" alt="${esc(b.name)}" />` : `<div class="brand">${esc(b.name)}</div>`}</div>
  <div style="text-align:right">
    <h1>Liquidación al propietario</h1>
    <div class="muted">Periodo ${esc(period)}</div>
    ${data.draft ? '<div class="draft">Vista previa · sin guardar</div>' : ''}
  </div>
</header>
<div class="parties">
  <div><div class="label">Administrador</div><strong>${esc(b.name)}</strong>${issuerLines.map((l) => `<div>${esc(l)}</div>`).join('')}</div>
  <div><div class="label">Propietario</div><strong>${esc(s.ownerName)}</strong><div>NIF ${esc(s.ownerTaxId)}</div>${s.ownerIbanLast4 ? `<div>Cuenta terminada en ${esc(s.ownerIbanLast4)}</div>` : ''}</div>
</div>
<h2>Resumen</h2>
<table class="summary"><tbody>${summary}</tbody></table>
${info.length ? `<div class="info">${info.map((i) => `<p>${i}</p>`).join('')}</div>` : ''}
<h2>Cobros (${s.payments.length})</h2>
${
  payments
    ? `<table><thead><tr><th>Fecha</th><th>Factura</th><th>Inquilino</th><th>Trastero</th><th class="num">Importe</th><th class="num">Devuelto</th></tr></thead><tbody>${payments}</tbody></table>`
    : '<p class="muted">Sin cobros en el periodo.</p>'
}
<h2>Gastos (${s.expenseLines.length})</h2>
${
  expenses
    ? `<table><thead><tr><th>Fecha</th><th>Concepto</th><th>Local</th><th class="num">Importe</th></tr></thead><tbody>${expenses}</tbody></table>`
    : '<p class="muted">Sin gastos en el periodo.</p>'
}
<footer>Generada el ${esc(data.generatedAtLabel)} por ${esc(b.name)}.</footer>
</body></html>`;
}
