import type { Prisma } from '@storageos/database';

const DAY = 86_400_000;

/** Lo que dura un pago por adelantado sin cobrar antes de descartarse. */
export const ADVANCE_PAYMENT_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Descarta (borrado lógico) los pagos por adelantado que nadie llegó a cobrar:
 * si siguieran ahí, la facturación mensual daría su periodo por facturado. No
 * se tocan los que tienen un cobro en marcha ni los que aún esperan la
 * respuesta del banco (una orden de Redsys de los dos últimos días).
 */
export async function discardExpiredAdvances(
  db: Pick<Prisma.TransactionClient, 'invoice' | 'redsysOrder'>,
  tenantId: string,
  opts: { contractId?: string; now?: Date } = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const stale = await db.invoice.findMany({
    where: {
      tenantId,
      status: 'draft',
      deletedAt: null,
      // Al pedir uno nuevo del mismo contrato se descarta el anterior.
      advanceExpiresAt: opts.contractId ? { not: null } : { lt: now },
      ...(opts.contractId ? { contractId: opts.contractId } : {}),
      payments: { none: { status: { in: ['pending', 'processing', 'succeeded'] } } },
    },
    select: { id: true },
  });
  if (stale.length === 0) return;
  const awaiting = await db.redsysOrder.findMany({
    where: {
      tenantId,
      status: { in: ['pending', 'charging', 'applying', 'review'] },
      createdAt: { gt: new Date(now.getTime() - 2 * DAY) },
    },
    select: { invoiceId: true, extraInvoiceIds: true },
  });
  const busy = new Set(awaiting.flatMap((o) => [o.invoiceId, ...o.extraInvoiceIds]));
  const ids = stale.map((s) => s.id).filter((id) => !busy.has(id));
  if (ids.length === 0) return;
  await db.invoice.updateMany({
    where: { id: { in: ids }, status: 'draft' },
    data: { deletedAt: now },
  });
}
