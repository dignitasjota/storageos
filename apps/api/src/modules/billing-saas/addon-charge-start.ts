import type { Prisma } from '@storageos/database';

/** Lo único que necesita: el delegado de los extras (cliente normal o transacción). */
type AddonsDb = { tenantSubscriptionAddon: Prisma.TransactionClient['tenantSubscriptionAddon'] };

/**
 * Primer pago del plan tras la prueba o el solo lectura, por cualquier vía
 * (pago a mano, remesa, Redsys, aviso de Stripe o cambio de plan del admin):
 * los extras que se cobran a mano empiezan a cobrarse desde `base`.
 *
 * - Sin fecha: se contrataron en la prueba o en el solo lectura y esperaban al
 *   pago del plan (decisión del 03-12).
 * - Con una fecha anterior: en el solo lectura no se pudieron usar, así que no
 *   deben esos meses (antes la tarea de impagos los suspendía al día siguiente
 *   de pagar).
 *
 * Los suspendidos y los cancelados con deuda no se tocan: su deuda es otra.
 */
export function startAddonCharges(
  db: AddonsDb,
  tenantId: string,
  base: Date,
): Promise<Prisma.BatchPayload> {
  return db.tenantSubscriptionAddon.updateMany({
    where: {
      tenantId,
      billingMode: { not: 'stripe' },
      suspendedAt: null,
      cancelledAt: null,
      cancelAt: null,
      OR: [{ nextChargeAt: null }, { nextChargeAt: { lt: base } }],
      addon: { isSystem: false },
    },
    data: { nextChargeAt: base },
  });
}
