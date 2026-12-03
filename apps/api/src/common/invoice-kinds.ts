import { LEGACY_BALANCE_KIND, RECEIVABLE_INVOICE_KINDS } from '@storageos/shared';

/**
 * Documentos que son deuda cobrable del inquilino: las facturas y los saldos
 * anteriores (deuda importada del sistema anterior). Para Deudores, aging,
 * «Hoy», estado de cuenta, expedientes de impago, remesas, portal…
 *
 * Lo que mide la facturación (libros, 303/347, Veri*Factu, Holded, facturado,
 * cuenta de resultados) sigue filtrando `kind: 'invoice'`: un saldo anterior
 * no es una factura nuestra.
 */
export const RECEIVABLE_KIND = { in: [...RECEIVABLE_INVOICE_KINDS] as string[] };

export function isLegacyBalance(kind: string | null | undefined): boolean {
  return kind === LEGACY_BALANCE_KIND;
}
