import { InjectQueue } from '@nestjs/bullmq';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { JOB_EXPIRED_REASON } from '@storageos/shared';
import { Queue } from 'bullmq';

import { impersonationContext } from '../../common/async-context/impersonation-context';
import { invoiceInActivePlan } from '../../common/payment-plan-guard';
import { afterId, sweepPages } from '../../common/sweep';
import { OPERATING_TENANT, tenantHold } from '../../common/tenant-suspension';
import { DOMAIN_EVENTS, type DomainEventPayload } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_PAYMENTS_AUTO_CHARGE, QUEUE_PAYMENTS } from '../queues/queues.module';

import { PaymentsService } from './payments.service';

export interface AutoChargeJobData {
  tenantId: string;
  invoiceId: string;
  /** Emitida durante una sesión de soporte: el cobro se apunta también a ella. */
  impersonationId?: string;
  /** La recuperó el repaso porque no llegó a encolarse. */
  missed?: boolean;
}

/**
 * Cobro automatico al emitir factura (opt-in por tenant via
 * `tenants.auto_charge_on_issue`).
 *
 * El listener `@OnEvent` corre SIEMPRE en el API (los eventos de dominio se
 * emiten in-process por `InvoicesService.issue`); solo encola. El cobro
 * real lo hace `processAutoCharge` desde la cola BullMQ `payments`
 * (consumida por el worker en produccion, o por el API con
 * `ENABLE_WORKERS_IN_API=true`), para no bloquear el issue con Stripe.
 *
 * Filosofia de skips: cualquier factura no cobrable (F2 sin customer, sin
 * metodo de pago default, pendiente <= 0, flag apagado entre el encolado y
 * el proceso) se salta con log y el job termina OK. Un cobro RECHAZADO por
 * el gateway tampoco lanza: el payment queda `failed` y entra el dunning;
 * los retries de BullMQ quedan reservados para errores de infraestructura.
 */
@Injectable()
export class AutoChargeService {
  private readonly logger = new Logger(AutoChargeService.name);

  constructor(
    @InjectQueue(QUEUE_PAYMENTS) private readonly queue: Queue,
    private readonly admin: PrismaAdminService,
    private readonly payments: PaymentsService,
  ) {}

  @OnEvent(DOMAIN_EVENTS.invoice_issued)
  async onInvoiceIssued(payload: DomainEventPayload): Promise<void> {
    try {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: payload.tenantId },
        select: { autoChargeOnIssue: true },
      });
      if (!tenant?.autoChargeOnIssue) return;
      const impersonationId = impersonationContext.getStore()?.impersonationId;
      await this.queue.add(JOB_PAYMENTS_AUTO_CHARGE, {
        tenantId: payload.tenantId,
        invoiceId: payload.entityId,
        ...(impersonationId ? { impersonationId } : {}),
      } satisfies AutoChargeJobData);
      this.logger.log(
        `[auto-charge] encolado cobro para invoice ${payload.entityId} (tenant ${payload.tenantId})`,
      );
    } catch (err) {
      // Defensivo: un fallo aqui no debe romper el issue ni el resto de
      // listeners del evento.
      this.logger.error(
        `[auto-charge] error encolando invoice ${payload.entityId}: ${(err as Error).message}`,
        (err as Error).stack,
      );
    }
  }

  /**
   * Facturas emitidas hace poco que se quedaron sin encolar (el proceso se
   * reinició o Redis no contestó). El `jobId` hace que cada una entre una vez.
   */
  async requeueMissed(now = new Date()): Promise<number> {
    const invoices = await this.admin.invoice.findMany({
      where: {
        status: 'issued',
        kind: 'invoice',
        deletedAt: null,
        chargeHeldAt: null,
        issueOnPayment: false,
        total: { gt: 0 },
        issueDate: { gte: new Date(now.getTime() - 2 * 86_400_000) },
        updatedAt: { lt: new Date(now.getTime() - 15 * 60_000) },
        payments: { none: {} },
        tenant: { autoChargeOnIssue: true, deletedAt: null },
        customer: {
          paymentMethods: {
            some: { isDefault: true, deletedAt: null, type: { in: ['card', 'sepa_debit'] } },
          },
        },
      },
      select: { id: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    for (const inv of invoices) {
      await this.queue.add(
        JOB_PAYMENTS_AUTO_CHARGE,
        { tenantId: inv.tenantId, invoiceId: inv.id, missed: true } satisfies AutoChargeJobData,
        { jobId: `auto-charge-missed-${inv.id}` },
      );
    }
    return invoices.length;
  }

  /**
   * El cobro llevaba demasiado en la cola: no se hace (nadie lo espera ya) y
   * queda en la actividad de la factura. Si sigue sin pagarse, entra en los
   * reintentos y recordatorios de siempre.
   */
  async expire(data: AutoChargeJobData): Promise<{ charged: false; reason: string }> {
    const invoice = await this.admin.invoice.findFirst({
      where: { id: data.invoiceId, tenantId: data.tenantId },
      select: { id: true },
    });
    if (invoice) {
      await this.admin.auditLog.create({
        data: {
          tenantId: data.tenantId,
          action: 'invoice.auto_charge_expired',
          entityType: 'Invoice',
          entityId: invoice.id,
          changes: { reason: JOB_EXPIRED_REASON },
        },
      });
    }
    return this.skip(data.invoiceId, 'expired');
  }

  async processAutoCharge(data: AutoChargeJobData): Promise<{ charged: boolean; reason?: string }> {
    const { impersonationId } = data;
    return impersonationId
      ? impersonationContext.run({ impersonationId }, () => this.charge(data))
      : this.charge(data);
  }

  private async charge(data: AutoChargeJobData): Promise<{ charged: boolean; reason?: string }> {
    const { tenantId, invoiceId } = data;
    // Re-chequear el flag: pudo apagarse entre el encolado y el proceso.
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { autoChargeOnIssue: true },
    });
    if (!tenant?.autoChargeOnIssue) {
      return this.skip(invoiceId, 'flag_disabled');
    }
    // Recuperado por el repaso: si entretanto ya se intentó, no se repite.
    if (data.missed && (await this.admin.payment.count({ where: { invoiceId, tenantId } }))) {
      return this.skip(invoiceId, 'already_attempted');
    }
    // Con el negocio parado no se cobra a sus inquilinos: queda en espera
    // y `releaseHeld` lo intenta cuando vuelve a estar al día.
    const hold = await tenantHold(this.admin, tenantId);
    if (hold) {
      await this.admin.invoice.updateMany({
        where: { id: invoiceId, tenantId, chargeHeldAt: null },
        data: { chargeHeldAt: new Date() },
      });
      return this.skip(invoiceId, `tenant_${hold}`);
    }
    const invoice = await this.admin.invoice.findFirst({
      where: { id: invoiceId, tenantId, deletedAt: null },
      select: {
        id: true,
        status: true,
        customerId: true,
        total: true,
        amountPaid: true,
        issueOnPayment: true,
        productSale: { select: { id: true } },
      },
    });
    if (!invoice) return this.skip(invoiceId, 'invoice_not_found');
    // Las ventas de productos se cobran en el mostrador o desde el portal en el
    // momento: cobrarlas aquí otra vez sería un doble cargo.
    if (invoice.productSale) return this.skip(invoiceId, 'product_sale');
    // Primera factura de una reserva online: se emite precisamente porque se
    // está cobrando; cobrarla aquí otra vez sería un doble cargo.
    if (invoice.issueOnPayment) return this.skip(invoiceId, 'issued_on_payment');
    if (invoice.status !== 'issued' && invoice.status !== 'overdue') {
      return this.skip(invoiceId, `status_${invoice.status}`);
    }
    if (!invoice.customerId) return this.skip(invoiceId, 'no_customer'); // F2
    if (Number(invoice.total) - Number(invoice.amountPaid) <= 0) {
      return this.skip(invoiceId, 'nothing_pending');
    }
    // Con un plan de pagos acordado se cobra lo del plan, no la factura entera.
    if (await invoiceInActivePlan(this.admin, invoiceId)) {
      return this.skip(invoiceId, 'in_payment_plan');
    }
    const defaultPm = await this.admin.paymentMethod.findFirst({
      where: {
        tenantId,
        customerId: invoice.customerId,
        deletedAt: null,
        type: { in: ['card', 'sepa_debit'] },
      },
      select: { id: true },
    });
    if (!defaultPm) return this.skip(invoiceId, 'no_payment_method');

    let payment: Awaited<ReturnType<PaymentsService['chargeInvoice']>>;
    try {
      payment = await this.payments.chargeInvoice({
        tenantId,
        userId: null,
        invoiceId,
        input: {},
        notifyCustomerOnFailure: true,
        meta: {},
      });
    } catch (err) {
      // Sin un método que se pueda usar ahora (p. ej. su pasarela está apagada)
      // no hay nada que cobrar: no es un rechazo.
      const code =
        err instanceof HttpException
          ? (err.getResponse() as { code?: string } | string | undefined)
          : undefined;
      if (typeof code === 'object' && code?.code === 'no_payment_method') {
        return this.skip(invoiceId, 'no_payment_method');
      }
      throw err;
    }
    this.logger.log(
      `[auto-charge] invoice ${invoiceId} -> payment ${payment.id} (${payment.status})`,
    );
    return { charged: true };
  }

  /**
   * Cobros retenidos de tenants que ya pagaron su suscripción: se vuelven a
   * encolar (el proceso re-comprueba todo). Cada factura se reclama de forma
   * atómica para no encolarla dos veces entre réplicas.
   */
  async releaseHeld(): Promise<number> {
    let released = 0;
    await sweepPages(
      {
        logger: this.logger,
        task: 'cobros retenidos',
        maxMs: 30 * 60_000,
        page: (after, take) =>
          this.admin.invoice.findMany({
            where: { ...afterId(after), chargeHeldAt: { not: null }, tenant: OPERATING_TENANT },
            select: { id: true, tenantId: true, chargeHeldAt: true },
            orderBy: { id: 'asc' },
            take,
          }),
      },
      async (held) => {
        for (const inv of held) {
          const claimed = await this.admin.invoice.updateMany({
            where: { id: inv.id, chargeHeldAt: { not: null } },
            data: { chargeHeldAt: null },
          });
          if (claimed.count === 0) continue;
          try {
            await this.queue.add(JOB_PAYMENTS_AUTO_CHARGE, {
              tenantId: inv.tenantId,
              invoiceId: inv.id,
            } satisfies AutoChargeJobData);
          } catch (err) {
            // Sin cola no hay cobro: vuelve a quedar retenida y se corta el repaso.
            await this.admin.invoice.updateMany({
              where: { id: inv.id, tenantId: inv.tenantId, chargeHeldAt: null },
              data: { chargeHeldAt: inv.chargeHeldAt },
            });
            throw err;
          }
          released += 1;
        }
      },
    );
    return released;
  }

  private skip(invoiceId: string, reason: string): { charged: false; reason: string } {
    this.logger.log(`[auto-charge] skip invoice ${invoiceId}: ${reason}`);
    return { charged: false, reason };
  }
}
