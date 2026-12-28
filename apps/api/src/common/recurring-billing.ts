import { STARTED_CONTRACT_WHERE } from './pre-opening';

import type { Prisma } from '@storageos/database';

/**
 * Contratos que factura la facturación mensual: vivos, ya empezados (no las
 * reservas de un local por abrir) y sin los de prueba.
 */
export function recurringContractWhere(tenantId: string): Prisma.ContractWhereInput {
  return {
    tenantId,
    status: { in: ['active', 'ending'] },
    deletedAt: null,
    customer: { isTest: false },
    ...STARTED_CONTRACT_WHERE,
  };
}

/**
 * Facturas que dan un periodo por facturado: cualquiera que lo solape, también
 * un borrador o una anulada (quien la canceló no quiere que vuelva a salir
 * sola). `[a,b]` solapa con `[from,to]` si `a <= to && b >= from`.
 */
export function coveringInvoiceWhere(from: Date, to: Date): Prisma.InvoiceWhereInput {
  return { deletedAt: null, periodStart: { lte: to }, periodEnd: { gte: from } };
}

/** «noviembre de 2026» a partir de `YYYY-MM`. */
export function monthName(month: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString('es-ES', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
