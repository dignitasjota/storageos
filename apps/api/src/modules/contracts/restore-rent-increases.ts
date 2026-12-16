import type { Prisma } from '@storageos/database';

/**
 * El inquilino cancela su baja: las subidas que ya se le habían anunciado y se
 * saltaron por estar de baja vuelven a quedar pendientes (si su cuota sigue
 * siendo la de entonces). Con la fecha ya pasada, se aplican esa noche.
 */
export async function restoreSkippedRentIncreases(
  tx: Prisma.TransactionClient,
  contractId: string,
  priceMonthly: number,
): Promise<void> {
  const items = await tx.rentIncreaseItem.findMany({
    where: {
      contractId,
      status: 'skipped',
      skipReason: 'contract_ending',
      rentIncrease: { status: { in: ['scheduled', 'applied'] } },
    },
    select: { id: true, rentIncreaseId: true, oldPrice: true },
  });
  for (const item of items) {
    if (Math.abs(Number(item.oldPrice) - priceMonthly) > 0.001) continue;
    await tx.rentIncreaseItem.update({
      where: { id: item.id },
      data: { status: 'pending', skipReason: null, appliedAt: null },
    });
    await tx.rentIncrease.updateMany({
      where: { id: item.rentIncreaseId, status: 'applied' },
      data: { status: 'scheduled', appliedAt: null },
    });
  }
}
