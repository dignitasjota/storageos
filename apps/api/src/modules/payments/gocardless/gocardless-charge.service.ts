import { Injectable, Logger } from '@nestjs/common';

import { GoCardlessClient, GoCardlessRejectedError } from './gocardless-client';
import { GoCardlessSettingsService } from './gocardless-settings.service';

import type { GoCardlessPayment } from './gocardless-client';
import type { ChargeResult, GatewayChargeLookup, RefundResult } from '../payment-gateway.interface';

/**
 * Cobro de una factura por GoCardless: crea un Payment contra el mandato, con
 * una clave de idempotencia ligada a nuestro pago. Sin respuesta, el resultado
 * es `unknown`: lo aclaran el webhook o el repaso de cobros sin resolver. El
 * cobro SEPA queda `processing` (liquidación en días); el resultado definitivo
 * (`payments.confirmed`/`failed`) llega por webhook y lo aplica
 * `PaymentsService.syncFromWebhook`.
 *
 * No depende de `PaymentsService`/`PaymentMethodsService` (vive en el módulo
 * core de GoCardless): así `PaymentsModule` lo puede importar sin ciclo.
 */
@Injectable()
export class GoCardlessChargeService {
  private readonly logger = new Logger(GoCardlessChargeService.name);

  constructor(
    private readonly client: GoCardlessClient,
    private readonly settings: GoCardlessSettingsService,
  ) {}

  /** ¿Se puede cobrar ahora por GoCardless (activado y con credenciales)? */
  async available(tenantId: string): Promise<boolean> {
    const resolved = await this.settings.getResolved(tenantId);
    return !!resolved?.enabled;
  }

  /**
   * Estado de un cobro en GoCardless. null si no lo conoce; lanza si no se pudo
   * consultar (sin credenciales o sin respuesta): entonces no se sabe nada.
   */
  async findCharge(args: {
    tenantId: string;
    gatewayPaymentId: string;
  }): Promise<GatewayChargeLookup | null> {
    const resolved = await this.requireCredentials(args.tenantId);
    const payment = await this.client.getPayment(
      resolved.accessToken,
      resolved.environment,
      args.gatewayPaymentId,
    );
    return payment ? toLookup(payment) : null;
  }

  /**
   * Busca el cobro de un pago nuestro del que no se llegó a conocer el id de
   * GoCardless (por los metadatos). null = comprobado que no se creó: el mandato
   * está en esta cuenta y ninguno de sus cobros es ese. Lanza si no se puede
   * comprobar (sin respuesta, otra cuenta u otro entorno).
   */
  async findByPaymentId(args: {
    tenantId: string;
    paymentId: string;
    mandateId: string;
    since: Date;
  }): Promise<GatewayChargeLookup | null> {
    const resolved = await this.requireCredentials(args.tenantId);
    await this.client.getMandate(resolved.accessToken, resolved.environment, args.mandateId);
    const payments = await this.client.listPayments(resolved.accessToken, resolved.environment, {
      mandateId: args.mandateId,
      createdAfter: args.since,
    });
    const match = payments.find((p) => p.metadata.paymentId === args.paymentId);
    return match ? toLookup(match) : null;
  }

  /** Para consultar vale con las credenciales, aunque el cobro esté desactivado. */
  private async requireCredentials(tenantId: string) {
    const resolved = await this.settings.getResolved(tenantId);
    if (!resolved) throw new Error('gocardless_not_configured');
    return resolved;
  }

  async charge(args: {
    tenantId: string;
    /** Id del mandato de GoCardless (el token descifrado del PaymentMethod). */
    mandateId: string;
    amountCents: number;
    currency: string;
    description: string;
    metadata?: Record<string, string>;
    idempotencyKey: string;
  }): Promise<ChargeResult> {
    const resolved = await this.settings.getResolved(args.tenantId);
    if (!resolved?.enabled) {
      return { gatewayPaymentId: '', status: 'failed', failureReason: 'gocardless_not_enabled' };
    }
    try {
      const res = await this.client.createPayment(resolved.accessToken, resolved.environment, {
        mandateId: args.mandateId,
        amountCents: args.amountCents,
        currency: args.currency,
        description: args.description,
        idempotencyKey: args.idempotencyKey,
        ...(args.metadata ? { metadata: args.metadata } : {}),
      });
      return { gatewayPaymentId: res.id, status: chargeStatus(res.status) };
    } catch (err) {
      this.logger.warn(
        `Cobro GoCardless falló (tenant ${args.tenantId}): ${(err as Error).message}`,
      );
      if (err instanceof GoCardlessRejectedError) {
        return { gatewayPaymentId: '', status: 'failed', failureReason: err.message };
      }
      // No se sabe si el cobro se creó: queda en curso hasta aclararlo.
      return { gatewayPaymentId: '', status: 'unknown' };
    }
  }

  /**
   * Reembolsa (total o parcial) un cobro de GoCardless ya confirmado. `failed`
   * solo si GoCardless lo niega (o no está activo): no se ha devuelto nada. Sin
   * una respuesta clara es `unknown`: puede haberse creado. `processing` =
   * enviado (liquidación SEPA en días); `succeeded` = ya devuelto.
   */
  async refund(args: {
    tenantId: string;
    /** Id del Payment de GoCardless (`gatewayPaymentId` del payment). */
    paymentId: string;
    amountCents: number;
    /** Suma total reembolsada del payment (incluido este reembolso), en céntimos. */
    totalAmountConfirmationCents: number;
    reason?: string;
    idempotencyKey: string;
    /** Ya se pidió y no se supo si se hizo: se busca antes de pedirla otra vez. */
    checkExisting?: boolean;
  }): Promise<RefundResult> {
    const resolved = await this.settings.getResolved(args.tenantId);
    if (!resolved?.enabled) {
      // Sin poder preguntar, una devolución sin confirmar sigue sin confirmar.
      return {
        gatewayRefundId: `gc_refund_failed_${args.paymentId}`,
        status: args.checkExisting ? 'unknown' : 'failed',
      };
    }
    try {
      const existing = args.checkExisting
        ? (
            await this.client.listRefunds(
              resolved.accessToken,
              resolved.environment,
              args.paymentId,
            )
          ).find((r) => r.metadata.refundKey === args.idempotencyKey)
        : undefined;
      const res =
        existing ??
        (await this.client.createRefund(resolved.accessToken, resolved.environment, {
          paymentId: args.paymentId,
          amountCents: args.amountCents,
          totalAmountConfirmationCents: args.totalAmountConfirmationCents,
          metadata: {
            refundKey: args.idempotencyKey,
            ...(args.reason ? { reason: args.reason.slice(0, 200) } : {}),
          },
          idempotencyKey: args.idempotencyKey,
        }));
      return { gatewayRefundId: res.id, status: refundStatus(res.status) };
    } catch (err) {
      this.logger.warn(
        `Reembolso GoCardless falló (tenant ${args.tenantId}): ${(err as Error).message}`,
      );
      return {
        gatewayRefundId: `gc_refund_failed_${args.paymentId}`,
        status: err instanceof GoCardlessRejectedError ? 'failed' : 'unknown',
      };
    }
  }
}

/** Solo los estados finales sin dinero devuelto dan la devolución por no hecha. */
function refundStatus(status: string): RefundResult['status'] {
  if (status === 'paid') return 'succeeded';
  return ['failed', 'bounced', 'cancelled', 'funds_returned'].includes(status)
    ? 'failed'
    : 'processing';
}

/**
 * `pending_submission`/`submitted` y cualquier otro estado → en curso; solo los
 * terminales dan el cobro por hecho o por no hecho.
 */
function chargeStatus(status: string): 'succeeded' | 'failed' | 'processing' {
  if (status === 'confirmed' || status === 'paid_out') return 'succeeded';
  return ['failed', 'cancelled', 'customer_approval_denied', 'charged_back'].includes(status)
    ? 'failed'
    : 'processing';
}

function toLookup(payment: GoCardlessPayment): GatewayChargeLookup {
  const status = chargeStatus(payment.status);
  return {
    gatewayPaymentId: payment.id,
    status,
    ...(status === 'failed' ? { failureReason: `gocardless:${payment.status}` } : {}),
    metadata: payment.metadata,
  };
}
