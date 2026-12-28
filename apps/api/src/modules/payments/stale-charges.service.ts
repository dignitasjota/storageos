import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { formatEur } from '../../common/format';
import { afterId, sweep } from '../../common/sweep';
import { claimAlert } from '../admin/alert-state';
import { DOMAIN_EVENTS, type StaffNoticePayload } from '../automations/domain-events';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import { GoCardlessChargeService } from './gocardless/gocardless-charge.service';
import { PAYMENT_GATEWAY, PaymentGateway } from './payment-gateway.interface';
import { PaymentMethodsService } from './payment-methods.service';
import {
  PaymentsService,
  bundledPaymentSiblings,
  paymentIdsFromMetadata,
} from './payments.service';
import { REDSYS_APPLY_RETRY_AFTER_MS, RedsysOrdersService } from './redsys/redsys-orders.service';

const MINUTE_MS = 60_000;
/** Margen antes de consultar un cobro sin respuesta (el webhook suele llegar antes). */
export const STALE_LOOKUP_AFTER_MS = 10 * MINUTE_MS;
/** Sin rastro en Stripe pasado este tiempo: el cargo no llegó a hacerse. */
export const STRIPE_NOT_FOUND_AFTER_MS = 60 * MINUTE_MS;
/** Igual en GoCardless: comprobado que no está, el cargo no llegó a hacerse. */
export const GOCARDLESS_NOT_FOUND_AFTER_MS = 60 * MINUTE_MS;
/** Orden de Redsys sin respuesta ni notificación pasado este tiempo: no se cobró. */
export const REDSYS_EXPIRE_AFTER_MS = 24 * 60 * MINUTE_MS;

/** Un cobro con identificador tarda días en confirmarse: se consulta a partir de aquí. */
export const REVIEW_IN_PROGRESS_AFTER_MS = 3 * 24 * 60 * MINUTE_MS;
/** Días hábiles en curso a partir de los cuales se avisa al equipo. */
export const STUCK_NOTICE_BUSINESS_DAYS = 10;
/** El aviso de un mismo cobro no se repite. */
const STUCK_NOTICE_ONCE_MINUTES = 10 * 365 * 24 * 60;

export interface ReviewInProgressResult {
  resolved: number;
  failed: number;
  noticed: number;
}

/** Corre cada 15 minutos: lo que puede durar cada parte del repaso. */
const SWEEP_MAX_MS = 3 * 60_000;

export interface StaleChargesResult {
  resolved: number;
  failed: number;
  expiredRedsysOrders: number;
  appliedRedsysOrders: number;
}

/**
 * Cierra los cobros que se quedaron «en curso» sin saber su resultado:
 * - Stripe sin respuesta (corte de red, error del servidor): se busca el cobro
 *   por nuestro id de pago; si existe se aplica su estado y si no aparece en
 *   una hora se da por no hecho.
 * - GoCardless sin respuesta: igual, buscando entre los cobros del mandato; sin
 *   poder comprobarlo, sigue en curso.
 * - Pagos `pending` antiguos (pendientes de autenticación): se cancelan.
 * - Redsys con tarjeta guardada sin respuesta del banco: si en 24 h no llega la
 *   notificación, la orden se da por no cobrada (si la notificación llega
 *   después, se aplica igualmente y se avisa si sobra dinero).
 * - Redsys aprobado que se quedó a medio aplicar (corte del proceso): se termina
 *   de aplicar, una sola vez.
 * Hasta que se cierran, la factura no se puede volver a cobrar (evita cobrar
 * dos veces lo que quizá ya se cobró).
 */
@Injectable()
export class StaleChargesService {
  private readonly logger = new Logger(StaleChargesService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly payments: PaymentsService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly goCardless: GoCardlessChargeService,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly redsysOrders: RedsysOrdersService,
  ) {}

  async run(now = new Date()): Promise<StaleChargesResult> {
    const result: StaleChargesResult = {
      resolved: 0,
      failed: 0,
      expiredRedsysOrders: 0,
      appliedRedsysOrders: 0,
    };
    await this.resolveStripe(now, result);
    await this.resolveGoCardless(now, result);
    await this.applyRedsys(now, result);
    await this.settleRedsysPayments(now, result);
    await this.expireRedsys(now, result);
    return result;
  }

  /**
   * Repaso diario de los cobros que llevan días en curso (Stripe y GoCardless):
   * si el aviso de la pasarela se perdió, se le pregunta por su estado; si sigue
   * sin resolverse a los 10 días hábiles, se avisa al equipo. Nunca da un cobro
   * por fallido sin que la pasarela lo diga.
   */
  async reviewInProgress(now = new Date()): Promise<ReviewInProgressResult> {
    const result: ReviewInProgressResult = { resolved: 0, failed: 0, noticed: 0 };
    const rows = await this.admin.payment.findMany({
      where: {
        gateway: { in: ['stripe', 'gocardless'] },
        status: 'processing',
        createdAt: { lt: new Date(now.getTime() - REVIEW_IN_PROGRESS_AFTER_MS) },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        tenantId: true,
        invoiceId: true,
        amount: true,
        gateway: true,
        gatewayPaymentId: true,
        stripeAccountId: true,
        createdAt: true,
        invoice: { select: { kind: true, invoiceNumber: true, sequenceNumber: true } },
      },
    });
    // Un cargo conjunto (factura y fianza) se mira una vez, por la factura.
    rows.sort(
      (a, b) =>
        Number(a.invoice?.kind === 'deposit_receipt') -
        Number(b.invoice?.kind === 'deposit_receipt'),
    );
    const seen = new Set<string>();
    for (const row of rows) {
      const key = row.gatewayPaymentId ?? row.id;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (row.gatewayPaymentId) await this.askGateway(row, row.gatewayPaymentId, result);
      } catch (err) {
        this.logger.warn(
          `[stale-charges] pago ${row.id} sin consultar: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        await this.noticeIfStuck(row, now, result);
      } catch (err) {
        this.logger.warn(
          `[stale-charges] pago ${row.id} sin avisar: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return result;
  }

  private async askGateway(
    row: {
      id: string;
      tenantId: string;
      gateway: string;
      stripeAccountId: string | null;
    },
    gatewayPaymentId: string,
    result: ReviewInProgressResult,
  ): Promise<void> {
    const account = row.stripeAccountId ? { stripeAccount: row.stripeAccountId } : {};
    const found =
      row.gateway === 'gocardless'
        ? await this.goCardless.findCharge({ tenantId: row.tenantId, gatewayPaymentId })
        : await this.gateway.findCharge({ paymentId: row.id, gatewayPaymentId, ...account });
    if (!found || found.status === 'processing') return;
    if (found.status === 'requires_action') {
      // Si no se puede cancelar, todavía podría completarse: se deja en curso.
      await this.gateway.cancelCharge({ gatewayPaymentId, ...account });
    }
    const newStatus = found.status === 'succeeded' ? 'succeeded' : 'failed';
    await this.payments.syncFromWebhook({
      tenantId: row.tenantId,
      gatewayPaymentId,
      newStatus,
      ...(newStatus === 'succeeded' ? { paidAt: new Date() } : {}),
      ...(newStatus === 'failed'
        ? { failureReason: found.failureReason ?? 'authentication_required' }
        : {}),
    });
    if (newStatus === 'failed') result.failed += 1;
    else result.resolved += 1;
  }

  private async noticeIfStuck(
    row: {
      id: string;
      tenantId: string;
      invoiceId: string | null;
      amount: unknown;
      gateway: string;
      createdAt: Date;
      invoice: { invoiceNumber: string; sequenceNumber: number } | null;
    },
    now: Date,
    result: ReviewInProgressResult,
  ): Promise<void> {
    if (businessDaysBetween(row.createdAt, now) < STUCK_NOTICE_BUSINESS_DAYS) return;
    const still = await this.admin.payment.count({
      where: { id: row.id, tenantId: row.tenantId, status: 'processing' },
    });
    if (still === 0) return;
    if (!(await claimAlert(this.admin, 'payment.stuck', row.id, STUCK_NOTICE_ONCE_MINUTES))) return;
    const gateway = row.gateway === 'gocardless' ? 'GoCardless' : 'Stripe';
    const number =
      row.invoice && row.invoice.sequenceNumber > 0 ? ` (${row.invoice.invoiceNumber})` : '';
    await this.events.emitAsync(DOMAIN_EVENTS.staff_notice, {
      tenantId: row.tenantId,
      type: 'payment.stuck',
      title: 'Un cobro lleva demasiado tiempo sin confirmarse',
      body: `El cobro de ${formatEur(Number(row.amount))} por ${gateway}${number} lleva más de ${STUCK_NOTICE_BUSINESS_DAYS} días hábiles en curso. Compruébalo en ${gateway} y revisa que sus avisos (webhook) estén bien configurados. Mientras siga en curso no se vuelve a cobrar ni se reclama.`,
      link: row.invoiceId ? `/invoices/${row.invoiceId}` : '/payments',
      invoiceId: row.invoiceId,
    } satisfies StaffNoticePayload);
    result.noticed += 1;
  }

  private async resolveStripe(now: Date, result: StaleChargesResult): Promise<void> {
    await sweep(
      {
        logger: this.logger,
        task: 'cobros de Stripe en curso',
        maxMs: SWEEP_MAX_MS,
        page: (after, take) =>
          this.admin.payment.findMany({
            where: {
              ...afterId(after),
              gateway: 'stripe',
              createdAt: { lt: new Date(now.getTime() - STALE_LOOKUP_AFTER_MS) },
              OR: [{ status: 'processing', gatewayPaymentId: null }, { status: 'pending' }],
              // Los justificantes de fianza cobrados junto a su factura se resuelven
              // con el pago de la factura (van en el mismo cargo).
              invoice: { kind: { not: 'deposit_receipt' } },
            },
            orderBy: { id: 'asc' },
            take,
            select: {
              id: true,
              tenantId: true,
              invoiceId: true,
              status: true,
              gatewayPaymentId: true,
              stripeAccountId: true,
              createdAt: true,
            },
          }),
      },
      async (row) => {
        try {
          const found = await this.gateway.findCharge({
            paymentId: row.id,
            gatewayPaymentId: row.gatewayPaymentId,
            ...(row.stripeAccountId ? { stripeAccount: row.stripeAccountId } : {}),
          });
          if (!found) {
            if (now.getTime() - row.createdAt.getTime() < STRIPE_NOT_FOUND_AFTER_MS) return;
            await this.markFailed(row, 'stripe', 'stripe_no_charge');
            result.failed += 1;
            return;
          }
          const hint = [...new Set([row.id, ...paymentIdsFromMetadata(found.metadata)])];
          if (found.status === 'requires_action') {
            await this.gateway
              .cancelCharge({
                gatewayPaymentId: found.gatewayPaymentId,
                ...(row.stripeAccountId ? { stripeAccount: row.stripeAccountId } : {}),
              })
              .catch(() => undefined);
          }
          const newStatus =
            found.status === 'requires_action'
              ? 'failed'
              : found.status === 'processing'
                ? 'processing'
                : found.status;
          await this.payments.syncFromWebhook({
            tenantId: row.tenantId,
            gatewayPaymentId: found.gatewayPaymentId,
            newStatus,
            ...(newStatus === 'succeeded' ? { paidAt: new Date() } : {}),
            ...(newStatus === 'failed'
              ? { failureReason: found.failureReason ?? 'authentication_required' }
              : {}),
            paymentIdsHint: hint,
          });
          if (newStatus === 'failed') result.failed += 1;
          else result.resolved += 1;
        } catch (err) {
          this.logger.warn(
            `[stale-charges] pago ${row.id} sin resolver: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    );
  }

  /** Cobros de GoCardless de los que no se llegó a conocer el identificador. */
  private async resolveGoCardless(now: Date, result: StaleChargesResult): Promise<void> {
    const rows = await this.admin.payment.findMany({
      where: {
        gateway: 'gocardless',
        status: 'processing',
        gatewayPaymentId: null,
        createdAt: { lt: new Date(now.getTime() - STALE_LOOKUP_AFTER_MS) },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        tenantId: true,
        invoiceId: true,
        paymentMethodId: true,
        createdAt: true,
        invoice: { select: { kind: true } },
      },
    });
    // La fianza cobrada junto a su factura se resuelve con el pago de la factura.
    rows.sort(
      (a, b) =>
        Number(a.invoice?.kind === 'deposit_receipt') -
        Number(b.invoice?.kind === 'deposit_receipt'),
    );
    for (const row of rows) {
      try {
        await this.resolveOneGoCardless(row, now, result);
      } catch (err) {
        this.logger.warn(
          `[stale-charges] pago ${row.id} sin resolver: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async resolveOneGoCardless(
    row: {
      id: string;
      tenantId: string;
      invoiceId: string | null;
      paymentMethodId: string | null;
      createdAt: Date;
    },
    now: Date,
    result: StaleChargesResult,
  ): Promise<void> {
    const paymentMethodId = row.paymentMethodId;
    if (!paymentMethodId) return;
    // Puede que ya lo haya resuelto el aviso o el pago principal de su cargo.
    const open = await this.admin.payment.count({
      where: { id: row.id, tenantId: row.tenantId, status: 'processing', gatewayPaymentId: null },
    });
    if (open === 0) return;
    const mandateId = await this.prisma.withTenant(
      (tx) => this.paymentMethods.decryptToken(tx, paymentMethodId),
      row.tenantId,
    );
    const found = await this.goCardless.findByPaymentId({
      tenantId: row.tenantId,
      paymentId: row.id,
      mandateId,
      // Margen por si los relojes no coinciden.
      since: new Date(row.createdAt.getTime() - STALE_LOOKUP_AFTER_MS),
    });
    if (!found) {
      if (now.getTime() - row.createdAt.getTime() < GOCARDLESS_NOT_FOUND_AFTER_MS) return;
      await this.markFailed(row, 'gocardless', 'gocardless_no_charge');
      result.failed += 1;
      return;
    }
    const adopted = await this.payments.adoptGoCardlessPayment({
      tenantId: row.tenantId,
      paymentId: row.id,
      gatewayPaymentId: found.gatewayPaymentId,
    });
    if (adopted !== 'adopted') return;
    if (found.status !== 'processing') {
      await this.payments.syncFromWebhook({
        tenantId: row.tenantId,
        gatewayPaymentId: found.gatewayPaymentId,
        newStatus: found.status === 'succeeded' ? 'succeeded' : 'failed',
        ...(found.status === 'succeeded' ? { paidAt: new Date() } : {}),
        ...(found.failureReason ? { failureReason: found.failureReason } : {}),
      });
    }
    if (found.status === 'failed') result.failed += 1;
    else result.resolved += 1;
  }

  /** Da por no hecho un cargo (y los justificantes que iban en él). */
  private async markFailed(
    row: { id: string; tenantId: string; invoiceId: string | null; createdAt: Date },
    gateway: 'stripe' | 'gocardless',
    reason: string,
  ): Promise<void> {
    const siblings = await bundledPaymentSiblings(this.admin, row.tenantId, gateway, row);
    await this.admin.payment.updateMany({
      where: {
        tenantId: row.tenantId,
        id: { in: [row.id, ...siblings] },
        status: { in: ['processing', 'pending'] },
        // Si entretanto ha llegado su identificador, el cargo existe.
        ...(gateway === 'gocardless' ? { gatewayPaymentId: null } : {}),
      },
      data: { status: 'failed', failureReason: reason },
    });
    this.logger.warn(`[stale-charges] pago ${row.id} sin cargo en la pasarela: ${reason}`);
  }

  /**
   * Órdenes de Redsys aprobadas por el banco que no terminaron de aplicarse, y
   * avisos al equipo que no llegaron a crearse.
   */
  private async applyRedsys(now: Date, result: StaleChargesResult): Promise<void> {
    const before = new Date(now.getTime() - REDSYS_APPLY_RETRY_AFTER_MS);

    await sweep(
      {
        logger: this.logger,
        task: 'órdenes de Redsys por aplicar',
        maxMs: SWEEP_MAX_MS,
        page: (after, take) =>
          this.admin.redsysOrder.findMany({
            where: {
              ...(after ? { order: { gt: after } } : {}),
              status: 'applying',
              applyingAt: { lt: before },
            },
            orderBy: { order: 'asc' },
            take,
            select: { order: true, tenantId: true },
          }),
        key: (o) => o.order,
      },
      async (o) => {
        try {
          if (await this.redsysOrders.resume(o.tenantId, o.order, now)) {
            result.appliedRedsysOrders += 1;
          }
        } catch (err) {
          this.logger.warn(
            `[stale-charges] orden de Redsys ${o.order} sin retomar: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    );

    await sweep(
      {
        logger: this.logger,
        task: 'avisos de Redsys sin crear',
        maxMs: SWEEP_MAX_MS,
        page: (after, take) =>
          this.admin.redsysOrder.findMany({
            where: {
              ...(after ? { order: { gt: after } } : {}),
              reviewReason: { not: null },
              reviewNotifiedAt: null,
              paidAt: { lt: before },
            },
            orderBy: { order: 'asc' },
            take,
            select: { order: true, tenantId: true },
          }),
        key: (o) => o.order,
      },
      async (o) => {
        await this.redsysOrders.notifyReview(o.tenantId, o.order);
      },
    );
  }

  /**
   * Pagos con tarjeta guardada en Redsys que siguen en curso aunque su orden ya
   * tiene respuesta del banco: el proceso se cortó antes de anotarla en el pago.
   */
  private async settleRedsysPayments(now: Date, result: StaleChargesResult): Promise<void> {
    const rows = await this.admin.payment.findMany({
      where: {
        gateway: 'redsys',
        status: 'processing',
        gatewayPaymentId: { not: null },
        createdAt: { lt: new Date(now.getTime() - STALE_LOOKUP_AFTER_MS) },
      },
      select: { gatewayPaymentId: true },
    });
    const ids = [...new Set(rows.flatMap((r) => r.gatewayPaymentId ?? []))];
    if (ids.length === 0) return;
    const orders = await this.admin.redsysOrder.findMany({
      where: { order: { in: ids }, status: { in: ['paid', 'failed'] } },
      select: { order: true, tenantId: true, status: true, dsResponse: true, paidAt: true },
    });
    for (const o of orders) {
      const paid = o.status === 'paid';
      try {
        await this.payments.syncFromWebhook({
          tenantId: o.tenantId,
          gatewayPaymentId: o.order,
          newStatus: paid ? 'succeeded' : 'failed',
          ...(paid
            ? { paidAt: o.paidAt ?? now }
            : { failureReason: `Redsys ${o.dsResponse ?? 'sin código'}` }),
        });
        if (paid) result.resolved += 1;
        else result.failed += 1;
      } catch (err) {
        this.logger.warn(
          `[stale-charges] pago de la orden ${o.order} sin resolver: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async expireRedsys(now: Date, result: StaleChargesResult): Promise<void> {
    await sweep(
      {
        logger: this.logger,
        task: 'órdenes de Redsys sin respuesta',
        maxMs: SWEEP_MAX_MS,
        page: (after, take) =>
          this.admin.redsysOrder.findMany({
            where: {
              ...(after ? { order: { gt: after } } : {}),
              status: 'charging',
              createdAt: { lt: new Date(now.getTime() - REDSYS_EXPIRE_AFTER_MS) },
            },
            select: { order: true, tenantId: true },
            orderBy: { order: 'asc' },
            take,
          }),
        key: (o) => o.order,
      },
      async (o) => {
        const { count } = await this.admin.redsysOrder.updateMany({
          where: { order: o.order, status: 'charging' },
          data: { status: 'expired' },
        });
        if (count === 0) return;
        await this.admin.payment.updateMany({
          where: {
            tenantId: o.tenantId,
            gateway: 'redsys',
            gatewayPaymentId: o.order,
            status: { in: ['processing', 'pending'] },
          },
          data: { status: 'failed', failureReason: 'redsys_no_response' },
        });
        result.expiredRedsysOrders += 1;
      },
    );
  }
}

/** Días de lunes a viernes transcurridos entre dos instantes (sin festivos). */
export function businessDaysBetween(from: Date, to: Date): number {
  const day = 24 * 60 * MINUTE_MS;
  let count = 0;
  for (let t = from.getTime() + day; t <= to.getTime(); t += day) {
    const weekday = new Date(t).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count += 1;
  }
  return count;
}
