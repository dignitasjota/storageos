import { roundHalfAway, toCents } from './money';

type Amount = { toString(): string } | number;

interface WithholdingItem {
  taxCategory: string;
  taxAmount: Amount;
  total: Amount;
}

export interface WithholdingDoc {
  withholdingAmount: Amount;
  correctionMethod: string | null;
  items: WithholdingItem[];
  rectifiesInvoice: {
    withholdingAmount: Amount;
    withholdingPct: Amount;
    items: WithholdingItem[];
  } | null;
}

/**
 * Base con retención de IRPF: las líneas sujetas o exentas, sin la fianza ni el
 * recargo (la misma que se usa al emitir, `InvoicesService.applyWithholding`).
 */
function baseCents(items: WithholdingItem[]): number {
  return items
    .filter((it) => it.taxCategory === 'S1' || it.taxCategory.startsWith('E'))
    .reduce((sum, it) => sum + toCents(it.total) - toCents(it.taxAmount), 0);
}

/**
 * Retención de IRPF que aporta una factura, con el mismo neto que el libro de
 * IVA:
 * - una sustitutiva cuenta solo la diferencia con la que sustituye;
 * - un abono (anulación, reembolso o rectificativa a la baja) no guarda
 *   retención, así que resta la que corresponde a la base que abona. Uno por
 *   toda la base resta exactamente la retención de la original.
 */
export function netWithholding(inv: WithholdingDoc): { base: number; amount: number } {
  let amount = toCents(inv.withholdingAmount);
  let base = amount > 0 ? baseCents(inv.items) : 0;
  const original = inv.rectifiesInvoice;
  const withheld = original ? toCents(original.withholdingAmount) : 0;
  if (original && withheld > 0) {
    const originalBase = baseCents(original.items);
    if (inv.correctionMethod === 'by_substitution') {
      amount -= withheld;
      base -= originalBase;
    } else {
      const credited = Math.min(originalBase, Math.max(0, -baseCents(inv.items)));
      base -= credited;
      amount -=
        credited === originalBase
          ? withheld
          : roundHalfAway((credited * Number(original.withholdingPct)) / 100);
    }
  }
  return { base: base / 100, amount: amount / 100 };
}
