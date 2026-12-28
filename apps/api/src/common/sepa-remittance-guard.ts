import { ConflictException } from '@nestjs/common';

import type { Prisma } from '@storageos/database';

/**
 * La factura está en una remesa SEPA generada y sin confirmar: el banco la
 * cobrará; cobrarla por otra vía la cobraría dos veces. Hay que esperar a
 * confirmar la remesa o cancelarla antes (409 `invoice_in_sepa_remittance`).
 */
export async function assertNotInSepaRemittance(
  db: Pick<Prisma.TransactionClient, 'sepaRemittanceItem'>,
  invoiceId: string,
): Promise<void> {
  const item = await db.sepaRemittanceItem.findFirst({
    where: { invoiceId, status: 'pending' },
    select: { remittance: { select: { name: true } } },
  });
  if (item) {
    throw new ConflictException({
      code: 'invoice_in_sepa_remittance',
      message: `La factura está en la remesa SEPA «${item.remittance.name}», pendiente de confirmar. El banco la cobrará: confirma o cancela la remesa antes de cobrarla de otra forma.`,
    });
  }
}

/** El banco lo cobró, pero falta aplicarlo a su factura o marcarlo como resuelto. */
export const UNAPPLIED_DEBIT_ITEM = {
  status: 'unapplied',
  unappliedResolvedAt: null,
} satisfies Prisma.SepaRemittanceItemWhereInput;

/**
 * El banco ya cobró un adeudo de esta factura y falta aplicarlo o resolverlo:
 * no se reclama, ni se recarga, ni se vuelve a cobrar por una pasarela (409
 * `sepa_debit_unapplied`). Registrar a mano un cobro sí se puede.
 */
export async function assertNoUnappliedDebit(
  db: Pick<Prisma.TransactionClient, 'sepaRemittanceItem'>,
  invoiceId: string,
): Promise<void> {
  const item = await db.sepaRemittanceItem.findFirst({
    where: { invoiceId, ...UNAPPLIED_DEBIT_ITEM },
    select: { remittance: { select: { name: true } } },
  });
  if (item) {
    throw new ConflictException({
      code: 'sepa_debit_unapplied',
      message: `El banco ya cobró un adeudo de esta factura en la remesa «${item.remittance.name}» y falta aplicarlo: no se reclama ni se cobra otra vez hasta aplicarlo o marcarlo como resuelto en la remesa.`,
    });
  }
}

/**
 * Adeudo que impide presentar su factura en otra remesa: está en el banco, se
 * cobró, o el banco lo cobró y falta aplicarlo o devolver el dinero. Volver a
 * domiciliarla cobraría dos veces al inquilino.
 */
export const UNSETTLED_DEBIT_ITEM = {
  OR: [{ status: { in: ['pending', 'collected'] } }, UNAPPLIED_DEBIT_ITEM],
} satisfies Prisma.SepaRemittanceItemWhereInput;

/**
 * Saldo del programa anterior con la reclamación pausada: no se domicilia (ni en
 * una remesa manual ni en la automática) hasta que el negocio lo active. Los que
 * ya van en una remesa generada no cambian.
 */
export const PAUSED_LEGACY_BALANCE = {
  kind: 'legacy_balance',
  dunningPaused: true,
} satisfies Prisma.InvoiceWhereInput;

/** ¿Es un saldo del programa anterior con la reclamación pausada? */
export function isPausedLegacyBalance(inv: { kind: string; dunningPaused: boolean }): boolean {
  return inv.kind === PAUSED_LEGACY_BALANCE.kind && inv.dunningPaused;
}

/**
 * Facturas sin un cobro que aún pueda entrar: ni un pago por pasarela en curso,
 * ni un adeudo en una remesa sin confirmar, ni un pago de Redsys ya aprobado que
 * se está registrando. Es lo que mira anular un documento
 * (un adeudo cobrado sin aplicar no lo impide: ese dinero se devuelve).
 */
const NO_INCOMING_PAYMENT = {
  payments: { none: { status: { in: ['pending', 'processing'] } } },
  sepaRemittanceItems: { none: { status: 'pending' } },
  redsysOrders: { none: { status: 'applying' } },
} satisfies Prisma.InvoiceWhereInput;

/**
 * Filtro Prisma de facturas que NO tienen un cobro en marcha: ni un pago por
 * pasarela en curso (`pending`/`processing`, p. ej. un adeudo SEPA que liquida
 * en días), ni un adeudo en una remesa SEPA sin confirmar, ni uno que el banco
 * cobró y falta aplicar o resolver, ni un pago de Redsys ya aprobado que se está
 * registrando. Lo usan el control de
 * impagos y la caducidad de las reservas online para no reclamar, recargar,
 * cortar el acceso ni cancelar algo que el inquilino ya está pagando.
 */
export const NO_PAYMENT_IN_FLIGHT = {
  payments: { none: { status: { in: ['pending', 'processing'] } } },
  sepaRemittanceItems: { none: { OR: [{ status: 'pending' }, UNAPPLIED_DEBIT_ITEM] } },
  redsysOrders: { none: { status: 'applying' } },
} satisfies Prisma.InvoiceWhereInput;

/**
 * Factura que se puede pagar ya: emitida o vencida, o el borrador del primer
 * pago de una reserva online (la factura se emite al cobrarse). Va como `OR`:
 * si la consulta ya lleva otro, se combina dentro de un `AND`.
 */
export const PAYABLE_INVOICE_WHERE = {
  OR: [
    { status: { in: ['issued', 'overdue'] } },
    // Un pago por adelantado sin cobrar no es algo que se deba.
    { status: 'draft', issueOnPayment: true, advanceExpiresAt: null },
  ],
} satisfies Prisma.InvoiceWhereInput;

/** ¿Puede entrar aún un cobro de esta factura (pasarela en curso o remesa sin confirmar)? */
export async function hasIncomingPayment(
  db: Pick<Prisma.TransactionClient, 'invoice'>,
  invoiceId: string,
): Promise<boolean> {
  const settled = await db.invoice.count({ where: { id: invoiceId, ...NO_INCOMING_PAYMENT } });
  return settled === 0;
}

/** ¿Tiene la factura un cobro en marcha (ver `NO_PAYMENT_IN_FLIGHT`)? */
export async function hasPaymentInFlight(
  db: Pick<Prisma.TransactionClient, 'invoice'>,
  invoiceId: string,
): Promise<boolean> {
  const settled = await db.invoice.count({ where: { id: invoiceId, ...NO_PAYMENT_IN_FLIGHT } });
  return settled === 0;
}

/**
 * Mandato con el que de verdad se puede cobrar: uno pendiente de firma no entra
 * en ninguna remesa.
 */
export const CHARGEABLE_MANDATE_WHERE = {
  status: 'active',
  signatureStatus: { in: ['signed', 'external'] },
};
