import { HttpException, Injectable, Logger } from '@nestjs/common';

import { invoiceInActivePlan } from '../../common/payment-plan-guard';
import { NO_PAYMENT_IN_FLIGHT } from '../../common/sepa-remittance-guard';
import { afterId, sweep } from '../../common/sweep';
import { OPERATING_TENANT } from '../../common/tenant-suspension';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PaymentsService } from './payments.service';

const DAY_MS = 86_400_000;

/**
 * Reintentos de cobro automático (smart retry): reintenta cobrar las facturas
 * VENCIDAS (`overdue`) con método de pago por defecto cobrable, con backoff
 * (un intento cada `interval` días, hasta `max` intentos) antes de dejar que el
 * dunning escale. Recupera cobros que fallaron por un rechazo puntual de la
 * tarjeta/SEPA sin intervención manual. Opt-in por tenant.
 */
@Injectable()
export class PaymentRetryService {
  private readonly logger = new Logger(PaymentRetryService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly payments: PaymentsService,
  ) {}

  async runRetries(): Promise<{ attempted: number; recovered: number }> {
    const tenants = await this.admin.tenant.findMany({
      where: {
        autoChargeRetryEnabled: true,
        // El reintento presupone que el cobro automático está activo.
        autoChargeOnIssue: true,
        // Negocio parado: sus cobros esperan (ver `chargeHeldAt`).
        AND: OPERATING_TENANT,
      },
      select: { id: true, autoChargeRetryMax: true, autoChargeRetryIntervalDays: true },
    });

    let attempted = 0;
    let recovered = 0;
    const now = new Date();

    for (const t of tenants) {
      const retryBefore = new Date(now.getTime() - t.autoChargeRetryIntervalDays * DAY_MS);

      await sweep(
        {
          logger: this.logger,
          task: 'reintentos de cobro',
          page: (after, take) =>
            this.admin.invoice.findMany({
              where: {
                ...afterId(after),
                tenantId: t.id,
                deletedAt: null,
                status: 'overdue',
                customerId: { not: null },
                // Lo importado del sistema anterior no se cobra solo hasta activarlo.
                dunningPaused: false,
                autoRetryCount: { lt: t.autoChargeRetryMax },
                OR: [{ autoRetryLastAt: null }, { autoRetryLastAt: { lte: retryBefore } }],
                // Ni con un cobro en curso ni en una remesa SEPA sin resolver (o con
                // un adeudo cobrado sin aplicar): se rechazaría sin llegar a la pasarela.
                ...NO_PAYMENT_IN_FLIGHT,
              },
              select: { id: true, customerId: true, total: true, amountPaid: true },
              orderBy: { id: 'asc' },
              take,
            }),
        },
        async (inv) => {
          if (!inv.customerId) return;
          // En un plan de pago activo: se paga por cuotas, no se reintenta entera.
          if (await invoiceInActivePlan(this.admin, inv.id)) return;
          if (Number(inv.total) - Number(inv.amountPaid) <= 0) return;
          // Algún método cobrable (card/SEPA; el cobro elige el de por defecto si
          // se puede usar); sin él no se cuenta el intento.
          const pm = await this.admin.paymentMethod.findFirst({
            where: {
              tenantId: t.id,
              customerId: inv.customerId,
              deletedAt: null,
              type: { in: ['card', 'sepa_debit'] },
            },
          });
          if (!pm) return;

          // El intento cuenta si llega a la pasarela (cobrado, rechazado o con un
          // error de la pasarela). Un rechazo previo (409 cobro en curso, 400 sin
          // método que se pueda usar…) no gasta un reintento. El cobro registra
          // su pago en curso antes de llamar a la pasarela, así que un corte a
          // mitad no lleva a cobrar dos veces.
          let counts = true;
          try {
            const payment = await this.payments.chargeInvoice({
              tenantId: t.id,
              userId: null,
              invoiceId: inv.id,
              input: {},
              notifyCustomerOnFailure: true,
              facilityScope: null,
              meta: {},
            });
            if (payment.status === 'succeeded') recovered++;
          } catch (err) {
            if (err instanceof HttpException && err.getStatus() < 500) counts = false;
            this.logger.log(
              `[payment-retry] invoice ${inv.id} sin cobrar: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
          // Sin contar, se respeta igualmente el intervalo hasta volver a mirarla.
          // updateMany: si la factura desaparece entretanto, no corta el repaso del resto.
          await this.admin.invoice.updateMany({
            where: { id: inv.id },
            data: counts
              ? { autoRetryCount: { increment: 1 }, autoRetryLastAt: now }
              : { autoRetryLastAt: now },
          });
          if (counts) attempted++;
        },
      );
    }

    return { attempted, recovered };
  }
}
