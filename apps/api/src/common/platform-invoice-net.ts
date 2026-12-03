import { platformInvoiceNet } from '@storageos/shared';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';
import type { Prisma } from '@storageos/database';

/**
 * Suma neta de facturas de suscripción con la regla común (`platformInvoiceNet`
 * en shared): una sustituida cuenta en su fecha, su sustitutiva solo la
 * diferencia (cero con los mismos importes) y los abonos restan. Es la misma
 * cifra que «Facturas emitidas», sus CSV y la exportación para la asesoría.
 * Devuelve la forma de un `aggregate` de Prisma para sustituirlo sin más.
 */
export async function platformInvoiceNetAggregate(
  admin: PrismaAdminService,
  where: Prisma.PlatformInvoiceWhereInput,
): Promise<{ _sum: { total: number; baseAmount: number; taxAmount: number }; _count: number }> {
  const rows = await admin.platformInvoice.findMany({
    where,
    select: {
      baseAmount: true,
      taxAmount: true,
      total: true,
      correctionMethod: true,
      rectifiesInvoice: { select: { baseAmount: true, taxAmount: true, total: true } },
    },
  });
  let base = 0;
  let tax = 0;
  let total = 0;
  for (const r of rows) {
    const net = platformInvoiceNet(platformInvoiceAmounts(r));
    base += Math.round(net.base * 100);
    tax += Math.round(net.tax * 100);
    total += Math.round(net.total * 100);
  }
  return {
    _sum: { total: total / 100, baseAmount: base / 100, taxAmount: tax / 100 },
    _count: rows.length,
  };
}

/** Importes de una fila de Prisma en la forma que pide `platformInvoiceNet`. */
export function platformInvoiceAmounts(r: {
  baseAmount: unknown;
  taxAmount: unknown;
  total: unknown;
  correctionMethod: string | null;
  rectifiesInvoice?: { baseAmount: unknown; taxAmount: unknown; total: unknown } | null;
}) {
  return {
    baseAmount: Number(r.baseAmount),
    taxAmount: Number(r.taxAmount),
    total: Number(r.total),
    correctionMethod: r.correctionMethod,
    rectifies: r.rectifiesInvoice
      ? {
          baseAmount: Number(r.rectifiesInvoice.baseAmount),
          taxAmount: Number(r.rectifiesInvoice.taxAmount),
          total: Number(r.rectifiesInvoice.total),
        }
      : null,
  };
}
