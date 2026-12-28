import type { Prisma } from '@storageos/database';

type Db = Pick<Prisma.TransactionClient, 'contract' | 'invoice'>;

/**
 * Horas que se guarda el trastero de una reserva online para firmar y pagar el
 * primer pago. El contrato entra en vigor con ese pago; sin él, queda sin
 * efecto (lo dice el contrato que se firma).
 */
export const BOOKING_HOLD_HOURS = 72;

/**
 * Una reserva online cuenta cuando se paga: hasta entonces solo retiene el
 * trastero. El plazo se limpia tarde, así que se mira también la factura.
 */
export const COMMITTED_CONTRACT_WHERE: Prisma.ContractWhereInput = {
  OR: [{ firstPaymentDeadline: null }, { invoices: { some: { status: 'paid', kind: 'invoice' } } }],
};

/**
 * Contratos que hacen de alguien un cliente: firmados y, si nacieron de una
 * reserva online, pagados. Quien reservó, firmó y nunca pagó no lo ha sido.
 */
export const CUSTOMER_CONTRACT_WHERE: Prisma.ContractWhereInput = {
  signedAt: { not: null },
  ...COMMITTED_CONTRACT_WHERE,
};

/**
 * Alta de autoservicio: la contrató el propio cliente (reserva online, chat,
 * WhatsApp o área de clientes), así que ningún usuario del equipo creó el
 * contrato. Se pide con `events` y se mira con `isSelfService`.
 *
 * En estas altas el mes gratis de una promoción nunca cae en el primer pago: se
 * cobra entero y el gratis es el primer mes completo de después.
 */
export const SELF_SERVICE_EVENTS = {
  where: { eventType: 'created', createdByUserId: null },
  select: { id: true },
  take: 1,
} satisfies Prisma.Contract$eventsArgs;

export const isSelfService = (contract: { events: unknown[] }): boolean =>
  contract.events.length > 0;

/**
 * ¿Es la primera factura de una reserva online (desde la web o el área de
 * clientes) que aún está en su plazo para pagarse? Esa factura se paga en la
 * propia reserva y, si no se paga a tiempo, la reserva caduca y la factura se
 * anula. Por eso no se avisa de ella al emitirse: llega con el justificante al
 * pagarla.
 */
export async function isPendingOnlineBookingInvoice(
  db: Db,
  tenantId: string,
  invoiceId: string,
  contractId: string | null,
): Promise<boolean> {
  if (!contractId) return false;
  const contract = await db.contract.findFirst({
    where: { id: contractId, tenantId },
    select: { firstPaymentDeadline: true },
  });
  if (!contract?.firstPaymentDeadline) return false;
  const first = await db.invoice.findFirst({
    where: { tenantId, contractId, kind: 'invoice', deletedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  return first?.id === invoiceId;
}
