import { ConflictException } from '@nestjs/common';

import type { Prisma } from '@storageos/database';

/**
 * Los cambios de estado se deciden con una lectura previa: antes de escribir,
 * se bloquean el trastero (mismo candado y orden que la firma) y el contrato, y
 * se comprueba que nadie lo ha cambiado entretanto.
 */
export async function assertContractUnchanged(
  tx: Prisma.TransactionClient,
  tenantId: string,
  seen: { id: string; unitId: string; status: string },
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}::text), hashtext(${seen.unitId}::text))`;
  const [now] = await tx.$queryRaw<{ status: string; unit_id: string }[]>`
    SELECT status::text AS status, unit_id::text AS unit_id
    FROM contracts WHERE id = ${seen.id}::uuid FOR NO KEY UPDATE`;
  if (now?.status !== seen.status || now.unit_id !== seen.unitId) {
    throw new ConflictException({
      code: 'contract_changed',
      message: 'El contrato acaba de cambiar. Vuelve a cargarlo y repite la operación.',
    });
  }
}
