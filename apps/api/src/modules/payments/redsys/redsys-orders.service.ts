import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { formatEur } from '../../../common/format';
import { toCents } from '../../../common/money';
import { InvoicesService } from '../../billing/invoices.service';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PaymentsService } from '../payments.service';

import { REDSYS_NOTICE_RULES } from './redsys-decision';
import { mismatchReason } from './redsys-review';

/** Una orden que lleva este tiempo aplicándose se quedó a medias: se retoma. */
export const REDSYS_APPLY_RETRY_AFTER_MS = 5 * 60_000;
/** Sin poder aplicarla en este tiempo, se avisa al equipo (y se sigue intentando). */
export const REDSYS_APPLY_NOTICE_AFTER_MS = 60 * 60_000;

/** Nota de los cobros de una orden: identifica lo que ya se aplicó de ella. */
export const redsysPaymentNote = (order: string) => `Redsys ${order}`;

interface OrderRow {
  order: string;
  tenantId: string;
  invoiceId: string;
  extraInvoiceIds: string[];
  amountCents: number;
  payMethod: string | null;
  paidAt: Date | null;
}

/**
 * Aplica a las facturas el dinero de una orden que el banco ha aprobado.
 *
 * La orden pasa a `applying` antes de tocar ninguna factura y a `paid` cuando
 * todo está aplicado: si el proceso se corta en medio, el aviso reenviado por
 * Redsys o el repaso de cobros la retoman. Retomarla es seguro: cada documento
 * admite un solo cobro por orden (se comprueba con su fila bloqueada).
 */
@Injectable()
export class RedsysOrdersService {
  private readonly logger = new Logger(RedsysOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  // Facturación y avisos dependen (de lejos) de los pagos: se piden al usarlos.
  private invoices(): InvoicesService {
    return this.moduleRef.get(InvoicesService, { strict: false });
  }

  private notifications(): NotificationsService {
    return this.moduleRef.get(NotificationsService, { strict: false });
  }

  /**
   * Reserva la aplicación de una orden aprobada: solo una llamada a la vez lo
   * consigue. También retoma una que se quedó a medias; false si otra la está
   * aplicando o ya se aplicó.
   */
  async claim(
    tenantId: string,
    order: string,
    dsResponse: string,
    now = new Date(),
  ): Promise<boolean> {
    const { count } = await this.prisma.withTenant(
      (tx) =>
        tx.redsysOrder.updateMany({
          where: { order, status: { in: [...REDSYS_NOTICE_RULES.tenant.approvedFrom] } },
          data: {
            status: 'applying',
            applyingAt: now,
            paidAt: now,
            dsResponse,
            reviewReason: null,
            reviewNotifiedAt: null,
          },
        }),
      tenantId,
    );
    return count > 0 || this.claimStale(tenantId, order, now);
  }

  /**
   * El banco dice que ha cobrado algo distinto de lo que se pidió: no se aplica
   * a ninguna factura, queda anotado y se avisa al equipo.
   */
  async holdForReview(
    tenantId: string,
    order: string,
    dsResponse: string,
    mismatch: string,
  ): Promise<void> {
    await this.prisma.withTenant(
      (tx) =>
        tx.redsysOrder.updateMany({
          where: { order, status: { in: [...REDSYS_NOTICE_RULES.tenant.mismatchFrom] } },
          data: {
            status: 'review',
            paidAt: new Date(),
            dsResponse,
            reviewReason: mismatchReason(order, mismatch),
            reviewNotifiedAt: null,
          },
        }),
      tenantId,
    );
    await this.notifyReview(tenantId, order);
  }

  /**
   * Un aviso que no cuadra sobre una orden ya pagada: sigue pagada y queda
   * anotado para el equipo (una vez; no pisa otra revisión).
   */
  async noteMismatchOnPaid(tenantId: string, order: string, mismatch: string): Promise<void> {
    await this.prisma.withTenant(
      (tx) =>
        tx.redsysOrder.updateMany({
          where: { order, status: 'paid', reviewReason: null },
          data: { reviewReason: mismatchReason(order, mismatch), reviewNotifiedAt: null },
        }),
      tenantId,
    );
    await this.notifyReview(tenantId, order);
  }

  /** El banco aprobó una orden que antes había denegado. Nunca lanza. */
  async notifyApprovedAfterDenial(row: {
    order: string;
    tenantId: string;
    invoiceId: string;
    amountCents: number;
  }): Promise<void> {
    try {
      await this.notifications().create(row.tenantId, {
        type: 'redsys.approved_after_denial',
        title: 'Cobro de Redsys aprobado después de denegarse',
        body: `El banco ha aprobado el pago de ${formatEur(row.amountCents / 100)} (orden ${row.order}), que antes había denegado o se dio por no cobrado. Si ya se cobró de otra forma, devuélvelo.`,
        link: `/invoices/${row.invoiceId}`,
        invoiceId: row.invoiceId,
      });
    } catch (err) {
      this.logger.error(
        `[redsys] aviso de la order ${row.order} sin crear: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Retoma una orden que se quedó a medias (repaso de cobros). */
  async resume(tenantId: string, order: string, now = new Date()): Promise<boolean> {
    const claimed = await this.claimStale(tenantId, order, now);
    return claimed ? this.apply(tenantId, order, now) : false;
  }

  private async claimStale(tenantId: string, order: string, now: Date): Promise<boolean> {
    const { count } = await this.prisma.withTenant(
      (tx) =>
        tx.redsysOrder.updateMany({
          where: {
            order,
            status: 'applying',
            applyingAt: { lt: new Date(now.getTime() - REDSYS_APPLY_RETRY_AFTER_MS) },
          },
          data: { applyingAt: now },
        }),
      tenantId,
    );
    return count > 0;
  }

  /**
   * Aplica la orden reservada. Nunca lanza: con un fallo técnico sigue
   * `applying` y la retoma el repaso (devuelve false).
   */
  async apply(tenantId: string, order: string, now = new Date()): Promise<boolean> {
    try {
      const row = await this.prisma.withTenant(
        (tx) => tx.redsysOrder.findUniqueOrThrow({ where: { order } }),
        tenantId,
      );
      try {
        const problem = await this.applyToInvoices(row);
        await this.prisma.withTenant(
          (tx) =>
            tx.redsysOrder.updateMany({
              where: { order, status: 'applying' },
              data: {
                status: 'paid',
                applyingAt: null,
                ...(problem ? { reviewReason: problem, reviewNotifiedAt: null } : {}),
              },
            }),
          tenantId,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.logger.error(`[redsys] order ${order} aprobada y sin aplicar todavía: ${reason}`);
        if (row.paidAt && now.getTime() - row.paidAt.getTime() >= REDSYS_APPLY_NOTICE_AFTER_MS) {
          await this.prisma.withTenant(
            (tx) =>
              tx.redsysOrder.updateMany({
                where: { order, status: 'applying', reviewReason: null },
                data: {
                  reviewReason: `Se confirmó un pago de Redsys de ${formatEur(row.amountCents / 100)} (orden ${order}) y todavía no se ha podido aplicar a la factura por un problema técnico. Se sigue intentando: no lo registres a mano ni lo vuelvas a cobrar.`,
                },
              }),
            tenantId,
          );
          await this.notifyReview(tenantId, order);
        }
        return false;
      }
      await this.notifyReview(tenantId, order);
      return true;
    } catch (err) {
      this.logger.error(
        `[redsys] order ${order} sin cerrar: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Aplica lo que falte de la orden. Devuelve lo que tiene que revisar el equipo. */
  private async applyToInvoices(row: OrderRow): Promise<string | null> {
    const { order, tenantId } = row;
    // Cobro con tarjeta guardada: el pago está en curso con el número de orden.
    // Se resuelve ese pago (y el de la fianza que fuera en él), sin crear otro.
    const own = await this.prisma.withTenant(
      (tx) =>
        tx.payment.findMany({
          where: { tenantId, gateway: 'redsys', gatewayPaymentId: order },
          select: { status: true, returnedAt: true },
        }),
      tenantId,
    );
    const inFlight = own.filter((p) => p.status === 'processing' || p.status === 'pending').length;
    // Ya estaba en la factura: el corte fue justo antes de cerrar la orden. Con
    // un cobro parcial volvería a caber, así que hay que mirarlo.
    if (inFlight === 0 && own.some((p) => p.status !== 'failed' || p.returnedAt)) return null;
    if (inFlight > 0) {
      await this.payments.syncFromWebhook({
        tenantId,
        gatewayPaymentId: order,
        newStatus: 'succeeded',
        paidAt: row.paidAt ?? new Date(),
      });
      return null;
    }

    const split = await this.split(row);
    const touched = new Map(split.applied.map((d) => [d.id, d]));
    const rejected: string[] = [];
    for (const { doc, cents } of split.parts) {
      try {
        await this.invoices().markPaidManually({
          tenantId,
          userId: null,
          invoiceId: doc.id,
          // Un solo aviso de pagado, cuando ya está todo aplicado.
          silentPaidEvent: true,
          onceByNote: true,
          input: {
            amount: cents / 100,
            // Con Bizum el TPV solo ofrece Bizum: el cobro es Bizum.
            methodType: row.payMethod === 'bizum' ? 'bizum' : 'card',
            notes: redsysPaymentNote(order),
            // Confirmación de un pago real por Redsys: salta el guard de adeudo en vuelo.
            overridePaymentInFlight: true,
            allowInSepaRemittance: true,
          },
          meta: {},
        });
        touched.set(doc.id, doc);
      } catch (err) {
        if (isAlreadyApplied(err)) {
          touched.set(doc.id, doc);
          continue;
        }
        // Un rechazo nuestro (ya no se puede pagar, no cabe…) no cambia por
        // reintentar: lo revisa el equipo. Lo demás se reintenta.
        if (!(err instanceof HttpException) || err.getStatus() >= 500) throw err;
        this.logger.warn(`[redsys] order ${order}: ${doc.id} no admite el cobro: ${err.message}`);
        rejected.push(`${formatEur(cents / 100)}: ${err.message}`);
      }
    }
    // Lo que quedó cobrado y no cabe en ninguna factura de la orden.
    if (split.leftoverCents > 0) {
      rejected.push(
        `${formatEur(split.leftoverCents / 100)} de más: lo pendiente ya se había pagado de otra forma o la factura ya no se puede cobrar`,
      );
    }

    // La fianza que va con su factura no avisa aparte: el correo de la factura
    // ya suma lo pagado de su fianza. Al retomar puede repetirse el aviso, que
    // es mejor que no darlo (de él depende, por ejemplo, el acceso).
    for (const doc of touched.values()) {
      if (doc.bundledWithInvoiceId && touched.has(doc.bundledWithInvoiceId)) continue;
      await this.invoices().emitPaidEvent(tenantId, doc.id);
    }
    if (rejected.length === 0) return null;
    return `Se confirmó un pago de Redsys de ${formatEur(row.amountCents / 100)} (orden ${order}) que no se ha podido aplicar entero a la factura (${rejected.join('; ')}). Revisa si hay que devolverlo o aplicarlo a otra factura.`;
  }

  /**
   * Reparte lo que falta por aplicar de una orden entre sus facturas y los
   * justificantes de fianza que van con ellas, cada factura seguida de su
   * fianza y en el orden de la orden.
   */
  private async split(row: OrderRow): Promise<{
    parts: { doc: OrderDoc; cents: number }[];
    applied: OrderDoc[];
    leftoverCents: number;
  }> {
    const mains = [row.invoiceId, ...row.extraInvoiceIds];
    const { docs, done } = await this.prisma.withTenant(async (tx) => {
      // Primero las facturas y después lo aplicado: si otro proceso aplica algo
      // entre las dos lecturas, cuenta como aplicado y no como sobrante.
      const found = await tx.invoice.findMany({
        where: {
          tenantId: row.tenantId,
          OR: [
            { id: { in: mains } },
            { bundledWithInvoiceId: { in: mains }, kind: 'deposit_receipt' },
          ],
          deletedAt: null,
        },
        select: {
          id: true,
          status: true,
          issueOnPayment: true,
          total: true,
          amountPaid: true,
          bundledWithInvoiceId: true,
        },
      });
      const payments = await tx.payment.findMany({
        where: {
          tenantId: row.tenantId,
          OR: [
            {
              gateway: 'manual',
              notes: redsysPaymentNote(row.order),
              invoiceId: { in: found.map((d) => d.id) },
            },
            {
              gateway: 'redsys',
              gatewayPaymentId: row.order,
              status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            },
          ],
        },
        select: { invoiceId: true, amount: true },
      });
      return { docs: found, done: payments };
    }, row.tenantId);

    const rank = (d: OrderDoc) => {
      const main = mains.indexOf(d.id);
      return main >= 0 ? main * 2 : mains.indexOf(d.bundledWithInvoiceId ?? '') * 2 + 1;
    };
    docs.sort((a, b) => rank(a) - rank(b));
    const appliedIds = new Set(done.map((p) => p.invoiceId));
    let remaining = row.amountCents - done.reduce((sum, p) => sum + toCents(p.amount), 0);
    const parts: { doc: OrderDoc; cents: number }[] = [];
    for (const doc of docs) {
      if (remaining <= 0) break;
      if (appliedIds.has(doc.id)) continue;
      // El borrador de una reserva online se emite al aplicarle el cobro.
      const payable =
        doc.status === 'issued' ||
        doc.status === 'overdue' ||
        (doc.status === 'draft' && doc.issueOnPayment);
      if (!payable) continue;
      const cents = Math.min(remaining, toCents(doc.total) - toCents(doc.amountPaid));
      if (cents <= 0) continue;
      parts.push({ doc, cents });
      remaining -= cents;
    }
    return {
      parts,
      applied: docs.filter((d) => appliedIds.has(d.id)),
      leftoverCents: Math.max(0, remaining),
    };
  }

  /**
   * Avisa al equipo de lo que una orden tiene por revisar. Se marca después de
   * crear el aviso: si algo falla, lo repite el repaso de cobros.
   */
  async notifyReview(tenantId: string, order: string): Promise<void> {
    try {
      const row = await this.prisma.withTenant(
        (tx) =>
          tx.redsysOrder.findFirst({
            where: { order, reviewReason: { not: null }, reviewNotifiedAt: null },
            select: { status: true, reviewReason: true, invoiceId: true },
          }),
        tenantId,
      );
      if (!row?.reviewReason) return;
      const mismatch = row.status === 'review';
      await this.notifications().create(tenantId, {
        type: mismatch ? 'redsys.notice_mismatch' : 'redsys.overpayment_needs_review',
        title: mismatch
          ? 'Un cobro de Redsys no coincide con lo que se pidió'
          : 'Cobro de Redsys sin aplicar — requiere revisión',
        body: row.reviewReason,
        link: `/invoices/${row.invoiceId}`,
        invoiceId: row.invoiceId,
      });
      await this.prisma.withTenant(
        (tx) =>
          tx.redsysOrder.updateMany({
            where: { order, reviewReason: row.reviewReason },
            data: { reviewNotifiedAt: new Date() },
          }),
        tenantId,
      );
    } catch (err) {
      this.logger.error(
        `[redsys] aviso de revisión de la order ${order} sin crear: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

interface OrderDoc {
  id: string;
  bundledWithInvoiceId: string | null;
}

function isAlreadyApplied(err: unknown): boolean {
  if (!(err instanceof HttpException)) return false;
  const res = err.getResponse();
  return typeof res === 'object' && (res as { code?: string }).code === 'payment_already_applied';
}
