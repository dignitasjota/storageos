import type { Prisma } from '@storageos/database';

/**
 * La baja en curso la pidió el inquilino desde su área (lo último apuntado en
 * el historial) y todavía no ha llegado la fecha de salida.
 */
export async function ownsMoveOut(
  tx: Prisma.TransactionClient,
  contract: { id: string; endDate: Date | null },
  today: Date | string,
): Promise<boolean> {
  const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
  if (contract.endDate && day(contract.endDate) < day(today)) return false;
  const last = await tx.contractEvent.findFirst({
    where: { contractId: contract.id, eventType: 'ending_requested' },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    select: { payload: true },
  });
  return (last?.payload as { channel?: string } | null)?.channel === 'portal';
}
