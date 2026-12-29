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

/**
 * Lo anulado de un saldo anterior que ya tenía cobros (se salda con una
 * compensación). Al inquilino se le sigue enseñando lo que quedó: `total`
 * menos esto. Necesita los pagos `credit_note` cobrados del documento.
 */
export function writtenOffCents(row: {
  kind: string;
  voidedAt: Date | null;
  payments: { amount: { toString(): string } | number }[];
}): number {
  if (!isLegacyBalance(row.kind) || !row.voidedAt) return 0;
  return row.payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0);
}

/** `include` de los pagos que pide `writtenOffCents`. */
export const WRITTEN_OFF_PAYMENTS = {
  where: { methodType: 'credit_note' as const, status: { not: 'failed' as const } },
  select: { amount: true },
};
