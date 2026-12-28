import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import StripeSDK from 'stripe';

type Stripe = InstanceType<typeof StripeSDK>;
type PaymentIntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'succeeded'
  | 'canceled'
  | 'requires_capture';

import {
  type ChargeParams,
  type ChargeResult,
  type CreateCustomerParams,
  type CreateCustomerResult,
  type CreateSetupIntentParams,
  type CreateSetupIntentResult,
  type GatewayChargeLookup,
  PaymentGateway,
  type PaymentMethodDetails,
  type RefundParams,
  type RefundResult,
  type WebhookEvent,
} from './payment-gateway.interface';

import type { Env } from '../../config/env.schema';

/**
 * Implementacion de PaymentGateway sobre Stripe. Usa el SDK oficial.
 *
 * Para tests usamos un STRIPE_SECRET_KEY=sk_test_dummy + mock de la
 * clase via Nest DI override; el SDK real solo se invoca contra la
 * Stripe API en dev manual y en produccion.
 */
@Injectable()
export class StripeGateway extends PaymentGateway {
  readonly providerName = 'stripe' as const;
  private readonly stripe: Stripe;
  private readonly webhookSecret: string;
  private readonly configured: boolean;
  /** Peticiones enviadas con cada clave en curso (el SDK repite solo). */
  private readonly attempts = new Map<string, Attempts>();

  constructor(config: ConfigService<Env, true>) {
    super();
    const apiKey = config.get('STRIPE_SECRET_KEY', { infer: true });
    // Con la clave placeholder de dev/test cualquier llamada a la API fallaría
    // con un 500 opaco: los flujos que tocan Stripe deben cortar antes.
    this.configured = Boolean(apiKey) && apiKey !== 'sk_test_dummy';
    this.stripe = new StripeSDK(apiKey, {
      typescript: true,
      telemetry: false,
    });
    this.stripe.on('request', (e: { idempotency_key?: string }) => {
      const calls = this.attempts.get(e.idempotency_key ?? '');
      if (calls) calls.sent += 1;
    });
    this.webhookSecret = config.get('STRIPE_WEBHOOK_SECRET', { infer: true }) ?? '';
  }

  /** True si hay una clave real de Stripe (no el placeholder de dev/test). */
  isConfigured(): boolean {
    return this.configured;
  }

  async createCustomer(args: CreateCustomerParams): Promise<CreateCustomerResult> {
    const c = await this.stripe.customers.create(
      {
        ...(args.email ? { email: args.email } : {}),
        name: args.name,
        metadata: args.metadata,
      },
      requestOptions(args.stripeAccount),
    );
    return { gatewayCustomerId: c.id };
  }

  async createSetupIntent(args: CreateSetupIntentParams): Promise<CreateSetupIntentResult> {
    const intent = await this.stripe.setupIntents.create(
      {
        customer: args.gatewayCustomerId,
        usage: 'off_session',
        payment_method_types: args.paymentMethodTypes ?? ['card', 'sepa_debit'],
      },
      requestOptions(args.stripeAccount),
    );
    if (!intent.client_secret) {
      throw new Error('Stripe no devolvio client_secret para el setup intent');
    }
    return { clientSecret: intent.client_secret, setupIntentId: intent.id };
  }

  async charge(args: ChargeParams): Promise<ChargeResult> {
    const calls: Attempts = { sent: 0 };
    if (args.idempotencyKey) this.attempts.set(args.idempotencyKey, calls);
    try {
      const intent = await this.stripe.paymentIntents.create(
        {
          amount: args.amountCents,
          currency: args.currency.toLowerCase(),
          customer: args.gatewayCustomerId,
          payment_method: args.paymentMethodToken,
          // Sin esto Stripe asume ['card'] y rechaza el confirm con un PM
          // sepa_debit. Un cobro SEPA queda en 'processing' hasta que el
          // banco liquida (2-5 dias habiles); el resultado final llega por
          // webhook payment_intent.succeeded/payment_failed.
          payment_method_types: [args.paymentMethodType],
          description: args.description,
          metadata: args.metadata,
          off_session: args.offSession,
          confirm: true,
          // Stripe Connect: cobro directo en la cuenta del tenant; la plataforma
          // se queda la comisión.
          ...(args.stripeAccount && args.applicationFeeCents
            ? { application_fee_amount: args.applicationFeeCents }
            : {}),
        },
        requestOptions(args.stripeAccount, args.idempotencyKey),
      );
      // Una respuesta sin el cobro (la de un intermediario) no dice nada.
      if (!intent?.id) {
        return { gatewayPaymentId: '', status: 'unknown', failureReason: 'stripe_unreachable' };
      }
      return {
        gatewayPaymentId: intent.id,
        status: this.mapIntentStatus(intent.status),
        ...(intent.status === 'requires_action' && intent.client_secret
          ? { clientSecret: intent.client_secret }
          : {}),
        ...(intent.last_payment_error?.message
          ? { failureReason: intent.last_payment_error.message }
          : {}),
      };
    } catch (err) {
      // Sin respuesta (red) o error del servidor de Stripe: no se sabe si el
      // cargo se hizo. No es un rechazo: el pago queda en curso hasta aclararlo.
      if (isUncertain(err, calls)) {
        const e = err as { payment_intent?: { id?: string } };
        return {
          gatewayPaymentId: e.payment_intent?.id ?? '',
          status: 'unknown',
          failureReason: 'stripe_unreachable',
        };
      }
      if (err instanceof StripeSDK.errors.StripeError) {
        const e = err as { payment_intent?: { id?: string }; message: string };
        return {
          gatewayPaymentId: e.payment_intent?.id ?? `pi_failed_${Date.now()}`,
          status: 'failed',
          failureReason: e.message,
        };
      }
      throw err;
    } finally {
      if (args.idempotencyKey) this.attempts.delete(args.idempotencyKey);
    }
  }

  /**
   * `failed` solo si Stripe lo niega; sin una respuesta clara es `unknown`: la
   * devolución puede haberse hecho.
   */
  async refund(args: RefundParams): Promise<RefundResult> {
    const calls: Attempts = { sent: 0 };
    if (args.idempotencyKey) this.attempts.set(args.idempotencyKey, calls);
    let r: { id: string; status: string | null };
    try {
      const existing = args.checkExisting ? await this.findRefund(args) : null;
      r = existing ?? (await this.createRefund(args));
      if (!r?.id) return { gatewayRefundId: '', status: 'unknown' };
    } catch (err) {
      const uncertain =
        args.checkExisting && calls.sent === 0
          ? true // No se ha podido ni comprobar la anterior.
          : isUncertain(err, calls);
      if (uncertain) return { gatewayRefundId: '', status: 'unknown' };
      if (err instanceof StripeSDK.errors.StripeError) {
        return { gatewayRefundId: '', status: 'failed' };
      }
      throw err;
    } finally {
      if (args.idempotencyKey) this.attempts.delete(args.idempotencyKey);
    }
    // `requires_action` y lo que no conozcamos: pedida y sin terminar.
    const status: RefundResult['status'] =
      r.status === 'succeeded'
        ? 'succeeded'
        : r.status === 'failed' || r.status === 'canceled'
          ? 'failed'
          : 'processing';
    const feeCents = args.applicationFeeRefundCents ?? 0;
    if (!args.stripeAccount || feeCents <= 0 || status === 'failed') {
      return { gatewayRefundId: r.id, status, applicationFeeRefundedCents: 0 };
    }
    try {
      // La comisión es un objeto de la plataforma ligado al cargo de la cuenta
      // conectada: se busca desde el cobro y se devuelve en la plataforma.
      const intent = await this.stripe.paymentIntents.retrieve(
        args.gatewayPaymentId,
        { expand: ['latest_charge'] },
        { stripeAccount: args.stripeAccount },
      );
      const charge = intent.latest_charge;
      const fee =
        charge && typeof charge === 'object'
          ? typeof charge.application_fee === 'string'
            ? charge.application_fee
            : (charge.application_fee?.id ?? null)
          : null;
      if (!fee) {
        return { gatewayRefundId: r.id, status, applicationFeeRefundedCents: 0 };
      }
      const feeRefund = await this.stripe.applicationFees.createRefund(
        fee,
        { amount: feeCents },
        args.idempotencyKey ? { idempotencyKey: `${args.idempotencyKey}-fee` } : undefined,
      );
      return { gatewayRefundId: r.id, status, applicationFeeRefundedCents: feeRefund.amount };
    } catch {
      return {
        gatewayRefundId: r.id,
        status,
        applicationFeeRefundedCents: 0,
        applicationFeeRefundFailed: true,
      };
    }
  }

  private createRefund(args: RefundParams) {
    return this.stripe.refunds.create(
      {
        payment_intent: args.gatewayPaymentId,
        amount: args.amountCents,
        ...(args.reason ? { reason: 'requested_by_customer' } : {}),
        // Para encontrarla si se pierde la respuesta (la clave caduca a las 24 h).
        ...(args.idempotencyKey ? { metadata: { refundKey: args.idempotencyKey } } : {}),
        // Stripe Connect: la comisión no se devuelve con `refund_application_fee`
        // (sería en proporción al cargo entero, fianza incluida) sino aparte,
        // por el importe exacto que corresponde a lo devuelto.
        ...(args.stripeAccount ? { refund_application_fee: false } : {}),
      },
      requestOptions(args.stripeAccount, args.idempotencyKey),
    );
  }

  /** La devolución que se pidió con esa misma clave; lanza si no se puede leer. */
  private async findRefund(args: RefundParams) {
    const { data } = await this.stripe.refunds.list(
      { payment_intent: args.gatewayPaymentId, limit: 100 },
      requestOptions(args.stripeAccount),
    );
    return data.find((r) => r.metadata?.refundKey === args.idempotencyKey) ?? null;
  }

  async getPaymentMethodDetails(
    token: string,
    stripeAccount?: string,
  ): Promise<PaymentMethodDetails> {
    const pm = await this.stripe.paymentMethods.retrieve(token, {}, requestOptions(stripeAccount));
    if (pm.type === 'card' && pm.card) {
      return {
        type: 'card',
        last4: pm.card.last4 ?? null,
        brand: pm.card.brand ?? null,
        expMonth: pm.card.exp_month ?? null,
        expYear: pm.card.exp_year ?? null,
        mandateReference: null,
      };
    }
    if (pm.type === 'sepa_debit' && pm.sepa_debit) {
      return {
        type: 'sepa_debit',
        last4: pm.sepa_debit.last4 ?? null,
        brand: 'sepa',
        expMonth: null,
        expYear: null,
        mandateReference: (pm.sepa_debit as { mandate?: string }).mandate ?? null,
      };
    }
    return {
      type: null,
      last4: null,
      brand: pm.type,
      expMonth: null,
      expYear: null,
      mandateReference: null,
    };
  }

  override async findCharge(args: {
    paymentId: string;
    gatewayPaymentId: string | null;
    stripeAccount?: string;
  }): Promise<GatewayChargeLookup | null> {
    const opts = requestOptions(args.stripeAccount);
    let intent:
      | {
          id: string;
          status: string;
          metadata: unknown;
          last_payment_error?: { message?: string } | null;
        }
      | undefined;
    if (args.gatewayPaymentId) {
      intent = await this.stripe.paymentIntents.retrieve(args.gatewayPaymentId, {}, opts);
    } else {
      const found = await this.stripe.paymentIntents.search(
        {
          query: `metadata['paymentId']:'${args.paymentId.replace(/[^0-9a-f-]/gi, '')}'`,
          limit: 1,
        },
        opts,
      );
      intent = found.data[0];
    }
    if (!intent) return null;
    if (!intent.id) throw new Error('Stripe no devolvió el cobro consultado');
    const status = this.mapIntentStatus(intent.status as PaymentIntentStatus);
    return {
      gatewayPaymentId: intent.id,
      status: status === 'unknown' ? 'processing' : status,
      ...(intent.last_payment_error?.message
        ? { failureReason: intent.last_payment_error.message }
        : {}),
      metadata: (intent.metadata ?? {}) as Record<string, string>,
    };
  }

  override async cancelCharge(args: {
    gatewayPaymentId: string;
    stripeAccount?: string;
  }): Promise<void> {
    await this.stripe.paymentIntents.cancel(
      args.gatewayPaymentId,
      {},
      requestOptions(args.stripeAccount),
    );
  }

  verifyWebhook(rawBody: Buffer, signatureHeader: string): WebhookEvent {
    const event = this.stripe.webhooks.constructEvent(rawBody, signatureHeader, this.webhookSecret);
    return {
      id: event.id,
      type: event.type,
      data: event.data as unknown as Record<string, unknown>,
      livemode: event.livemode,
      created: event.created,
    };
  }

  /**
   * Devuelve el cliente Stripe SDK crudo. Solo lo usa `BillingSaasService`
   * (Fase 8B) para Checkout Sessions y Billing Portal, que NO encajan en la
   * interfaz `PaymentGateway` (esa abstraccion es para cobrar a inquilinos,
   * no para gestionar la suscripcion del tenant).
   */
  getClient(): Stripe {
    return this.stripe;
  }

  private mapIntentStatus(status: PaymentIntentStatus): ChargeResult['status'] {
    switch (status) {
      case 'succeeded':
        return 'succeeded';
      case 'processing':
        return 'processing';
      case 'requires_action':
      case 'requires_confirmation':
      case 'requires_payment_method':
        return 'requires_action';
      case 'canceled':
        return 'failed';
      // Un estado que no conocemos no es un rechazo.
      default:
        return 'unknown';
    }
  }
}

interface Attempts {
  sent: number;
}

/**
 * ¿Queda sin saber si Stripe hizo lo pedido? Sin respuesta, con una ilegible o
 * con un error suyo, siempre. Y si el SDK ha repetido (con la misma clave: solo
 * lo hace si el intento anterior se perdió o falló en Stripe), también cuando
 * la repetición se rechaza sin llegar a mirarla: límite de peticiones o
 * credenciales. Una tarjeta rechazada o una petición no válida sí son la
 * respuesta a esa clave.
 */
function isUncertain(err: unknown, calls: Attempts): boolean {
  const { errors } = StripeSDK;
  if (err instanceof errors.StripeConnectionError || err instanceof errors.StripeAPIError) {
    return true;
  }
  if (!(err instanceof errors.StripeError)) return calls.sent > 0;
  return (
    calls.sent > 1 &&
    (err instanceof errors.StripeRateLimitError ||
      err instanceof errors.StripeAuthenticationError ||
      err instanceof errors.StripePermissionError)
  );
}

/** Opciones de petición: cuenta conectada (Stripe Connect) y clave de idempotencia. */
function requestOptions(
  stripeAccount?: string,
  idempotencyKey?: string,
): { stripeAccount?: string; idempotencyKey?: string } | undefined {
  if (!stripeAccount && !idempotencyKey) return undefined;
  return {
    ...(stripeAccount ? { stripeAccount } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}
