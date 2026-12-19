import type { Prisma } from '@storageos/database';

/**
 * Cortes por impago que aún no han llegado a la puerta. El corte se aplica en TrasterOS en
 * el momento (el código se suspende), pero en las puertas con gateway el código sigue
 * abriendo hasta que la controladora confirma que lo ha quitado. Mientras tanto queda su
 * ficha en `access_credential_sync` (se crea al salir el código hacia la controladora y se
 * borra cuando la orden `remove` se aplica).
 *
 * Devuelve, por inquilino, desde cuándo está pendiente (el corte más antiguo que aún abre).
 * Sin gateway, o con todo quitado, el inquilino no sale.
 */
export async function gatewayCutPendingSince(
  tx: Prisma.TransactionClient,
  customerIds: string[],
): Promise<Map<string, Date>> {
  const out = new Map<string, Date>();
  if (customerIds.length === 0) return out;
  const rows = await tx.accessCredentialSync.findMany({
    where: {
      credential: {
        customerId: { in: customerIds },
        status: 'suspended',
        suspendReason: { startsWith: 'dunning:' },
      },
      device: { controllerId: { not: null } },
    },
    select: { credential: { select: { customerId: true, suspendedAt: true, updatedAt: true } } },
  });
  for (const r of rows) {
    const customerId = r.credential.customerId;
    if (!customerId) continue;
    const since = r.credential.suspendedAt ?? r.credential.updatedAt;
    const current = out.get(customerId);
    if (!current || since < current) out.set(customerId, since);
  }
  return out;
}
