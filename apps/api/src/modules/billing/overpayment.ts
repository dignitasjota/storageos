import { toCents } from '../../common/money';

/**
 * Lo cobrado de más en una factura (un segundo cobro, o el cobro que entra en
 * una factura ya anulada), en céntimos. Devolverlo no es devolver la factura:
 * baja lo cobrado y no toca su estado ni los libros.
 *
 * Con una devolución normal anterior se resta también (antes de existir este
 * camino, el exceso se devolvía como una más): así nunca se devuelve dos veces.
 */
export function overpaidCents(invoice: {
  status: string;
  total: unknown;
  amountPaid: unknown;
  amountRefunded: unknown;
  withholdingAmount?: unknown;
  /** Saldado con un abono: no es dinero. */
  compensated?: unknown;
}): number {
  const paid = toCents(Number(invoice.amountPaid));
  if (invoice.status === 'draft') return 0;
  if (invoice.status === 'cancelled' || invoice.status === 'rectified') {
    const notMoney =
      toCents(Number(invoice.withholdingAmount ?? 0)) + toCents(Number(invoice.compensated ?? 0));
    return Math.max(0, paid - notMoney);
  }
  const total = toCents(Number(invoice.total));
  if (total < 0) return 0;
  return Math.max(0, paid - total - toCents(Number(invoice.amountRefunded)));
}
