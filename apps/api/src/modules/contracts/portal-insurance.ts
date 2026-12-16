import { lastBilledPeriodWhere } from '../../common/next-charge';
import { isPendingPreOpening } from '../../common/pre-opening';

import type { Prisma } from '@storageos/database';

const DAY = 86_400_000;

export interface InsuranceCoverageContract {
  id: string;
  startDate: Date;
  endDate: Date | null;
  billingStartsOn: Date | null;
  preOpening: boolean;
  preOpeningStartedAt: Date | null;
}

/**
 * Hasta qué día está ya facturado (o pagado fuera) cada contrato: el fin de su
 * última cuota o el día antes de que la app empiece a facturarlo.
 */
export async function billedUntil(
  db: Pick<Prisma.TransactionClient, 'invoice'>,
  tenantId: string,
  contracts: InsuranceCoverageContract[],
): Promise<Map<string, Date | null>> {
  const rows = await db.invoice.groupBy({
    by: ['contractId'],
    where: { ...lastBilledPeriodWhere, tenantId, contractId: { in: contracts.map((c) => c.id) } },
    _max: { periodEnd: true },
  });
  const last = new Map(rows.map((r) => [r.contractId, r._max.periodEnd]));
  return new Map(
    contracts.map((c) => {
      const migrated = c.billingStartsOn ? new Date(c.billingStartsOn.getTime() - DAY) : null;
      const billed = last.get(c.id) ?? null;
      return [c.id, billed && (!migrated || billed > migrated) ? billed : migrated];
    }),
  );
}

/**
 * Último día que cubre el seguro si el inquilino lo quita hoy: lo ya facturado
 * o, si no, el fin del mes. Sin haber empezado el contrato, `null` (se quita ya).
 */
export function insuranceRemovalDate(
  c: InsuranceCoverageContract,
  billed: Date | null,
  today: Date,
): Date | null {
  if (isPendingPreOpening(c) || c.startDate > today) return null;
  const monthEnd = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0));
  const covered = billed && billed >= today ? billed : monthEnd;
  return c.endDate && c.endDate < covered ? c.endDate : covered;
}
