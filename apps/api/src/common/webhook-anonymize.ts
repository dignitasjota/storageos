import { Prisma } from '@storageos/database';

const ERASED = 'No se ha enviado: sus datos se borraron a petición de la persona.';

/**
 * Vacía los envíos de webhooks que llevan datos de unos inquilinos o contactos
 * (nombre, email, teléfono): el contenido, la respuesta del servidor del negocio
 * (que puede repetirlo) y el error. Los que aún no habían salido quedan
 * fallidos. Las filas se conservan para las cifras.
 */
export async function anonymizeWebhookDeliveriesTx(
  tx: Prisma.TransactionClient,
  who: { customerIds?: string[]; leadIds?: string[] },
): Promise<number> {
  const customerIds = who.customerIds ?? [];
  const leadIds = who.leadIds ?? [];
  if (customerIds.length === 0 && leadIds.length === 0) return 0;
  const matches: Prisma.Sql[] = [];
  if (customerIds.length > 0) {
    matches.push(Prisma.sql`payload->>'customerId' IN (${Prisma.join(customerIds)})`);
  }
  if (leadIds.length > 0) {
    matches.push(Prisma.sql`payload->>'leadId' IN (${Prisma.join(leadIds)})`);
    matches.push(
      Prisma.sql`(payload->>'entityType' = 'lead' AND payload->>'entityId' IN (${Prisma.join(leadIds)}))`,
    );
  }
  return tx.$executeRaw`
    UPDATE webhook_deliveries
    SET payload = '{}'::jsonb,
        response_body = NULL,
        error_message = CASE WHEN status = 'pending' THEN ${ERASED} ELSE NULL END,
        status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END
    WHERE ${Prisma.join(matches, ' OR ')}`;
}
