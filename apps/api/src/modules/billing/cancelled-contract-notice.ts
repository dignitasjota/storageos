import { formatEur } from '../../common/format';
import { DOMAIN_EVENTS, type StaffNoticePayload } from '../automations/domain-events';

import type { PrismaService } from '../database/prisma.service';
import type { EventEmitter2 } from '@nestjs/event-emitter';

/**
 * Ha entrado dinero de un contrato cancelado: el equipo decide si se devuelve.
 * Un aviso por factura; nunca rompe el cobro.
 */
export async function noticeCancelledContractCharge(
  prisma: PrismaService,
  events: EventEmitter2,
  tenantId: string,
  invoiceId: string,
): Promise<void> {
  try {
    const title = 'Cobro de un contrato cancelado';
    const found = await prisma.withTenant(async (tx) => {
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId, contract: { status: 'cancelled' } },
        select: { amountPaid: true, contract: { select: { contractNumber: true } } },
      });
      if (!invoice) return null;
      const already = await tx.notification.count({
        where: {
          tenantId,
          type: 'contract.cancelled_with_money',
          title,
          link: `/invoices/${invoiceId}`,
        },
      });
      return already > 0 ? null : invoice;
    }, tenantId);
    if (!found) return;
    await events.emitAsync(DOMAIN_EVENTS.staff_notice, {
      tenantId,
      type: 'contract.cancelled_with_money',
      title,
      body: `Ha entrado un cobro del contrato ${found.contract?.contractNumber ?? ''}, que está cancelado (${formatEur(Number(found.amountPaid))} cobrados en la factura). Comprueba si hay que devolverlo.`,
      link: `/invoices/${invoiceId}`,
      invoiceId,
    } satisfies StaffNoticePayload);
  } catch {
    // El cobro ya está registrado: el aviso no puede deshacerlo.
  }
}
