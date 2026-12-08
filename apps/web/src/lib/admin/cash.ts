import { formatEur } from '@/lib/format';

/**
 * Textos del «cobrado» de la plataforma. Todo el panel usa la misma definición
 * (`packages/shared/src/admin/platform-cash.ts`): lo cobrado en el periodo por
 * la fecha de cobro, lo devuelto en él por la fecha de la devolución y el neto.
 * Lo devuelto se enseña siempre en su propia línea, para que cuadre con el
 * banco y ninguna devolución quede escondida dentro del neto.
 */

/** «Devuelto: −79,00 €» (o «Devuelto: 0,00 €»). */
export function refundedText(refunded: number): string {
  return `Devuelto: ${refunded > 0 ? '−' : ''}${formatEur(refunded)}`;
}

/** «Cobrado 158,00 € · Devuelto: −79,00 €». */
export function grossAndRefundedText(gross: number, refunded: number): string {
  return `Cobrado ${formatEur(gross)} · ${refundedText(refunded)}`;
}
