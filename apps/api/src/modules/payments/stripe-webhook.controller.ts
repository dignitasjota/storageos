import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  Logger,
  Post,
  Req,
  VERSION_NEUTRAL,
  forwardRef,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { Public } from '../../common/decorators/public.decorator';
import { ThrottleWebhook } from '../../common/decorators/throttle-presets';
import { BillingSaasService } from '../billing-saas/billing-saas.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PAYMENT_GATEWAY, PaymentGateway, WebhookEvent } from './payment-gateway.interface';
import { PaymentsService, paymentIdsFromMetadata } from './payments.service';
import {
  ApplicationFeeRefundsService,
  type StripeApplicationFeeLike,
} from './stripe-connect/application-fee-refunds.service';
import { StripeEventsService } from './stripe-events.service';
import { usableWebhookSecret } from './webhook-secret';

import type { Env } from '../../config/env.schema';
import type { Request } from 'express';

/**
 * Endpoint publico que recibe eventos de Stripe. La verificacion de
 * firma se hace con el header `Stripe-Signature` + `STRIPE_WEBHOOK_SECRET`.
 *
 * Necesita el raw body para verificar la firma. Configuramos
 * `app.use('/webhooks/stripe', express.raw(...))` en `main.ts`.
 *
 * Eventos manejados:
 *   - payment_intent.succeeded / payment_intent.payment_failed
 *   - charge.refunded (refunds hechos en el dashboard de Stripe)
 *   - charge.dispute.created (devoluciones SEPA / chargebacks)
 *   - charge.dispute.closed (contracargo de una suscripción perdido → abono)
 *   - application_fee.refunded (comisión de un cobro de un tenant devuelta: total al día)
 *   - charge.refunded / dispute de un cobro de SUSCRIPCIÓN → abono de su factura
 *   - setup_intent.succeeded (solo log)
 *   - customer.deleted (limpia payment_methods relacionados)
 */
// Webhook montado fuera del versioning: Stripe tiene la URL `/webhooks/stripe`
// registrada en su dashboard. Cambiarla rompe los eventos en produccion.
@Controller({ path: 'webhooks', version: VERSION_NEUTRAL })
export class StripeWebhookController {
  private readonly logger = new Logger(StripeWebhookController.name);

  constructor(
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    private readonly payments: PaymentsService,
    @Inject(forwardRef(() => BillingSaasService))
    private readonly saasBilling: BillingSaasService,
    private readonly stripeEvents: StripeEventsService,
    private readonly adminPrisma: PrismaAdminService,
    private readonly feeRefunds: ApplicationFeeRefundsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Public()
  @Post('stripe')
  @ThrottleWebhook()
  @HttpCode(HttpStatus.OK)
  async handle(@Req() req: Request): Promise<{ received: true }> {
    if (!usableWebhookSecret(this.config.get('STRIPE_WEBHOOK_SECRET', { infer: true }))) {
      throw new NotFoundException();
    }
    const signature = req.header('stripe-signature');
    if (!signature) {
      throw new BadRequestException('stripe-signature header ausente');
    }
    // Express raw middleware (main.ts) deja el buffer en req.body.
    const rawBody = (req as unknown as { body: Buffer }).body;
    if (!Buffer.isBuffer(rawBody)) {
      throw new BadRequestException('Raw body no disponible; configurar middleware');
    }

    let event;
    try {
      event = this.gateway.verifyWebhook(rawBody, signature);
    } catch (err) {
      this.logger.warn(`Firma de Stripe invalida: ${(err as Error).message}`);
      throw new BadRequestException('Firma invalida');
    }

    // Dedup: Stripe entrega at-least-once, asi que reintentos y duplicados
    // (incluso concurrentes) son normales. Solo la primera entrega de cada
    // `event.id` procesa; el resto se descarta aqui.
    const firstDelivery = await this.stripeEvents.markProcessed(event.id, event.type);
    if (!firstDelivery) {
      this.logger.log(`Evento Stripe duplicado descartado: ${event.id} (${event.type})`);
      return { received: true };
    }

    try {
      await this.dispatch(event);
    } catch (err) {
      // Liberar el event.id para que el retry de Stripe no sea descartado
      // como duplicado y pueda reprocesar.
      await this.stripeEvents.release(event.id);
      throw err;
    }
    await this.stripeEvents.markCompleted(event.id);
    return { received: true };
  }

  private async dispatch(event: WebhookEvent): Promise<void> {
    // El metadata.tenantId fue setado al crear el PaymentIntent.
    const tenantId = this.extractTenantId(event.data);

    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent = (event.data as { object: { id: string; metadata?: unknown } }).object;
        if (tenantId) {
          await this.payments.syncFromWebhook({
            tenantId,
            gatewayPaymentId: intent.id,
            newStatus: 'succeeded',
            paidAt: new Date(),
            paymentIdsHint: paymentIdsFromMetadata(intent.metadata),
          });
        }
        break;
      }
      case 'payment_intent.payment_failed': {
        const intent = (
          event.data as {
            object: { id: string; metadata?: unknown; last_payment_error?: { message?: string } };
          }
        ).object;
        if (tenantId) {
          await this.payments.syncFromWebhook({
            tenantId,
            gatewayPaymentId: intent.id,
            newStatus: 'failed',
            // Un cobro cuya respuesta se cortó no tiene aún el id del cobro.
            paymentIdsHint: paymentIdsFromMetadata(intent.metadata),
            ...(intent.last_payment_error?.message
              ? { failureReason: intent.last_payment_error.message }
              : {}),
          });
        }
        break;
      }
      case 'charge.refunded': {
        // Refund hecho en el gateway (tipicamente dashboard de Stripe):
        // sincronizamos payment + invoice para que no queden como `paid`.
        const charge = (event.data as { object: StripeChargeLike }).object;
        const intentId = stringId(charge.payment_intent);
        if (!intentId) {
          this.logger.warn(`charge.refunded sin payment_intent (event ${event.id})`);
          break;
        }
        // El metadata del charge hereda el del PaymentIntent, pero por si
        // acaso resolvemos el tenant buscando el payment por gateway id.
        const resolvedTenantId = tenantId ?? (await this.lookupTenantByPaymentIntent(intentId));
        if (!resolvedTenantId) {
          // ¿Cobro de una suscripción a la plataforma?
          const sub = await this.saasBilling.findSubscriptionPaymentByIntent(intentId);
          if (sub) {
            await this.saasBilling.syncSubscriptionRefund(
              sub.id,
              (charge.amount_refunded ?? 0) / 100,
            );
            break;
          }
          this.logger.warn(
            `charge.refunded sin tenant resoluble (event ${event.id}, intent ${intentId})`,
          );
          break;
        }
        await this.payments.syncRefundFromWebhook({
          tenantId: resolvedTenantId,
          gatewayPaymentId: intentId,
          amountRefunded: (charge.amount_refunded ?? 0) / 100,
        });
        break;
      }
      case 'charge.dispute.created': {
        // Devolucion bancaria SEPA (R-transaction) o chargeback de tarjeta:
        // revierte un payment ya succeeded + su invoice.
        const dispute = (event.data as { object: StripeDisputeLike }).object;
        const intentId = stringId(dispute.payment_intent);
        if (!intentId) {
          this.logger.warn(`charge.dispute.created sin payment_intent (event ${event.id})`);
          break;
        }
        const resolvedTenantId = tenantId ?? (await this.lookupTenantByPaymentIntent(intentId));
        if (!resolvedTenantId) {
          const sub = await this.saasBilling.findSubscriptionPaymentByIntent(intentId);
          if (sub) {
            await this.saasBilling.markSubscriptionDisputed(sub.id, dispute.reason ?? null);
            break;
          }
          this.logger.warn(
            `charge.dispute.created sin tenant resoluble (event ${event.id}, intent ${intentId})`,
          );
          break;
        }
        await this.payments.syncDisputeFromWebhook({
          tenantId: resolvedTenantId,
          gatewayPaymentId: intentId,
          ...(dispute.reason ? { reason: dispute.reason } : {}),
        });
        break;
      }
      case 'charge.dispute.closed': {
        // Contracargo de una suscripción resuelto: perdido → abono + impagada.
        // El de un inquilino ya se revirtió al abrirse: si se gana, vuelve a contar.
        const dispute = (event.data as { object: StripeDisputeLike }).object;
        const intentId = stringId(dispute.payment_intent);
        if (!intentId) break;
        const sub = await this.saasBilling.findSubscriptionPaymentByIntent(intentId);
        if (sub) {
          await this.saasBilling.closeSubscriptionDispute(
            sub.id,
            dispute.status === 'lost',
            (dispute.amount ?? 0) / 100,
          );
          break;
        }
        // Cobro a un inquilino: ganada → el cobro revertido vuelve a contar.
        const resolvedTenantId = tenantId ?? (await this.lookupTenantByPaymentIntent(intentId));
        if (resolvedTenantId) {
          await this.payments.syncDisputeClosedFromWebhook({
            tenantId: resolvedTenantId,
            gatewayPaymentId: intentId,
            status: dispute.status,
          });
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = (event.data as { object: StripeSubscriptionLike }).object;
        const { periodStart, periodEnd } = extractSubscriptionPeriod(sub);
        await this.saasBilling.syncSubscriptionFromStripe({
          stripeSubscriptionId: sub.id,
          stripeCustomerId:
            typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? ''),
          tenantIdHint: sub.metadata?.tenantId ?? null,
          status: sub.status,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
          planIdHint: sub.metadata?.planId ?? null,
          couponIdHint: sub.metadata?.couponId ?? null,
          billingCycleHint: sub.metadata?.billingCycle ?? null,
        });
        break;
      }
      case 'invoice.payment_succeeded': {
        const inv = (event.data as { object: StripeInvoiceLike }).object;
        // Persistimos el pago de la suscripción SaaS en BD (historial del tenant,
        // desacoplado del gateway). El cambio de status de la suscripción sigue
        // llegando por `customer.subscription.updated`.
        await this.saasBilling.recordStripeInvoiceFromWebhook(
          inv as unknown as Parameters<typeof this.saasBilling.recordStripeInvoiceFromWebhook>[0],
        );
        break;
      }
      case 'invoice.payment_failed': {
        // Desde la API 2025-03 (basil) la factura ya no trae `subscription`
        // (vive en `parent.subscription_details`): no se filtra por él. En la
        // cuenta de Stripe solo hay facturas de las suscripciones de los
        // tenants, y el tenant se resuelve por el cliente.
        const inv = (event.data as { object: StripeInvoiceLike }).object;
        await this.saasBilling.recordInvoicePaymentFailed(
          inv as unknown as Parameters<typeof this.saasBilling.recordInvoicePaymentFailed>[0],
        );
        break;
      }
      case 'application_fee.refunded': {
        // Comisión de la plataforma devuelta en un cobro de un tenant con su
        // Stripe (desde la app o desde el panel de Stripe): su total al día.
        const fee = (event.data as { object: StripeApplicationFeeLike }).object;
        await this.feeRefunds.syncFromStripe(fee);
        break;
      }
      case 'customer.deleted':
      case 'setup_intent.succeeded':
        // No-op (los manejamos sincronamente al registrar el metodo).
        break;
      default:
        this.logger.debug(`Evento Stripe sin handler: ${event.type}`);
    }
  }

  /** Saca tenantId del `metadata` del objeto Stripe si esta presente. */
  private extractTenantId(data: Record<string, unknown>): string | null {
    const obj = (data as { object?: { metadata?: Record<string, string> } }).object;
    return obj?.metadata?.tenantId ?? null;
  }

  /**
   * Fallback cuando el objeto Stripe no trae `metadata.tenantId`: resuelve
   * el tenant buscando el payment por `gatewayPaymentId`. Necesita el
   * cliente admin (bypass RLS) porque aqui aun no hay tenant context.
   */
  private async lookupTenantByPaymentIntent(intentId: string): Promise<string | null> {
    const payment = await this.adminPrisma.payment.findFirst({
      where: { gatewayPaymentId: intentId },
      select: { tenantId: true },
    });
    return payment?.tenantId ?? null;
  }
}

// ---------------------------------------------------------------------------
// Tipos minimos para tipar los objetos Stripe sin acoplar el controller al SDK.
// El parsing real ya lo hizo `verifyWebhook`; aqui solo describimos los
// campos que nos interesan.
// ---------------------------------------------------------------------------

interface StripeSubscriptionLike {
  id: string;
  customer: string | { id: string };
  status: string;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
  // En Stripe API 2025+ `current_period_*` ya no esta top-level: vive en cada
  // item de `items.data[]`. Conservamos los top-level como fallback por si la
  // cuenta esta en una version antigua.
  current_period_start?: number;
  current_period_end?: number;
  items?: {
    data?: Array<{
      current_period_start?: number;
      current_period_end?: number;
    }>;
  };
}

interface StripeDisputeLike {
  id: string;
  payment_intent: string | { id: string } | null;
  reason?: string;
  /** `charge.dispute.closed`: won | lost | … */
  status?: string;
  /** Importe disputado en céntimos. */
  amount?: number;
  metadata?: Record<string, string>;
}

interface StripeChargeLike {
  id: string;
  payment_intent: string | { id: string } | null;
  /** Acumulado reembolsado en centimos (Stripe siempre manda el total). */
  amount_refunded?: number;
  metadata?: Record<string, string>;
}

interface StripeInvoiceLike {
  id: string;
  customer: string | { id: string } | null;
  metadata?: Record<string, string>;
}

function extractSubscriptionPeriod(sub: StripeSubscriptionLike): {
  periodStart: number;
  periodEnd: number;
} {
  // La fuente actual de la API es cada `items.data[].current_period_*`. Con
  // add-ons en modo Stripe hay VARIOS items (plan + add-ons); todos comparten el
  // ciclo de la suscripción, pero no dependemos de `data[0]`: tomamos el item con
  // el `current_period_end` mayor (el ciclo completo del plan).
  const items = sub.items?.data ?? [];
  let periodStart = sub.current_period_start ?? 0;
  let periodEnd = sub.current_period_end ?? 0;
  for (const item of items) {
    if ((item.current_period_end ?? 0) >= periodEnd) {
      periodEnd = item.current_period_end ?? periodEnd;
      periodStart = item.current_period_start ?? periodStart;
    }
  }
  return { periodStart, periodEnd };
}

function stringId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return value.id;
}
