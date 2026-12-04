import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../../database/prisma-admin.service';
import { StripeGateway } from '../stripe.gateway';

/** Lo que nos importa de una comisión (`ApplicationFee`) de Stripe. */
export interface StripeApplicationFeeLike {
  id: string;
  /** Comisión cobrada y devuelta hasta ahora, en céntimos (acumulado). */
  amount: number;
  amount_refunded: number;
  /** Cobro en la cuenta del tenant (`ch_…`). */
  charge: string | { id: string } | null;
  /** Cuenta conectada del tenant (`acct_…`). */
  account: string | { id: string } | null;
}

const idOf = (v: string | { id: string } | null | undefined): string | null =>
  typeof v === 'string' ? v : (v?.id ?? null);

/**
 * Cuadra al céntimo la comisión devuelta (mejora 7). Stripe avisa con
 * `application_fee.refunded` cada vez que se devuelve comisión de un cobro de
 * un tenant con su Stripe: desde la app (lo anota también el reembolso) o desde
 * el panel de Stripe (antes se daba por no devuelta). El aviso trae el total
 * devuelto de esa comisión, así que se guarda el total (nunca a la baja): no
 * importa el orden ni que llegue dos veces.
 */
@Injectable()
export class ApplicationFeeRefundsService {
  private readonly logger = new Logger(ApplicationFeeRefundsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly stripe: StripeGateway,
  ) {}

  /** Devuelve cuántos pagos se han puesto al día (0 si no es de un cobro nuestro). */
  async syncFromStripe(fee: StripeApplicationFeeLike): Promise<number> {
    const chargeId = idOf(fee.charge);
    const account = idOf(fee.account);
    if (!chargeId || !account) return 0;
    let intentId: string | null = null;
    try {
      const charge = await this.stripe
        .getClient()
        .charges.retrieve(chargeId, {}, { stripeAccount: account });
      intentId = idOf(charge.payment_intent as string | { id: string } | null);
    } catch (err) {
      // Sin el cobro no se sabe de qué pago es: que Stripe lo reintente.
      this.logger.warn(`Comisión ${fee.id}: no se pudo leer el cobro ${chargeId}: ${String(err)}`);
      throw err;
    }
    if (!intentId) return 0;
    // El cargo puede llevar la factura y su fianza (un pago por documento con
    // el mismo id de Stripe): la comisión va solo en los que la tienen.
    const payments = await this.admin.payment.findMany({
      where: {
        gatewayPaymentId: intentId,
        stripeAccountId: account,
        applicationFeeAmount: { gt: 0 },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, applicationFeeAmount: true },
    });
    if (payments.length === 0) {
      this.logger.log(`Comisión ${fee.id}: ningún pago con el cobro ${intentId}`);
      return 0;
    }
    let left = Math.max(0, Math.trunc(fee.amount_refunded));
    let updated = 0;
    for (const p of payments) {
      const cap = Math.round(Number(p.applicationFeeAmount ?? 0) * 100);
      const cents = Math.min(left, cap);
      left -= cents;
      const amount = cents / 100;
      updated += await this.admin.$executeRaw`
        UPDATE payments
        SET application_fee_refunded = GREATEST(application_fee_refunded, ${amount}::numeric),
            updated_at = now()
        WHERE id = ${p.id}::uuid`;
    }
    return updated;
  }
}
