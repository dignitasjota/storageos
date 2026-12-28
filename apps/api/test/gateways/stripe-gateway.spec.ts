import { StripeConnectClient } from '../../src/modules/payments/stripe-connect/stripe-connect.client';
import { StripeGateway } from '../../src/modules/payments/stripe.gateway';
import { FakeGateway, HTML_ERROR, type GatewayReply } from '../helpers/fake-payment-gateway';

import type { ChargeParams } from '../../src/modules/payments/payment-gateway.interface';

// El SDK de Stripe no usa `fetch`: ningún dominio permitido por esa vía.
const gateway = new FakeGateway([]);
const config = {
  get: (name: string) => (name === 'STRIPE_SECRET_KEY' ? 'sk_test_servidor_simulado' : 'whsec_x'),
} as never;

/**
 * Lleva el SDK que ha creado el producto (con SUS reintentos) al servidor
 * local. Solo cambia la dirección y, si se pide, la espera.
 */
function pointToFake(sdk: unknown, timeoutMs?: number): void {
  const { _api } = sdk as { _api: Record<string, unknown> };
  Object.assign(_api, {
    host: '127.0.0.1',
    port: gateway.port,
    protocol: 'http',
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
  });
}

function stripe(timeoutMs?: number): StripeGateway {
  const g = new StripeGateway(config);
  pointToFake(g.getClient(), timeoutMs);
  return g;
}

const CHARGE: ChargeParams = {
  gatewayCustomerId: 'cus_1',
  paymentMethodToken: 'pm_1',
  paymentMethodType: 'card',
  amountCents: 12100,
  currency: 'EUR',
  description: 'Factura 1',
  metadata: { paymentId: 'p1' },
  offSession: true,
  idempotencyKey: 'charge-p1',
};
const intent = (status: string, extra: object = {}): GatewayReply => ({
  status: 200,
  json: { id: 'pi_1', object: 'payment_intent', status, ...extra },
});
const stripeError = (status: number, error: object): GatewayReply => ({ status, json: { error } });
const keys = () => gateway.requests.map((r) => r.headers['idempotency-key']);

describe('Stripe contra un servidor simulado', () => {
  beforeAll(() => gateway.start());
  afterAll(() => gateway.stop());

  describe('cobro', () => {
    it('cobrado: importe, método, metadatos y clave en la petición', async () => {
      gateway.reply(intent('succeeded'));
      expect(await stripe().charge(CHARGE)).toEqual({
        gatewayPaymentId: 'pi_1',
        status: 'succeeded',
      });
      expect(gateway.requests).toHaveLength(1);
      const [req] = gateway.requests;
      expect(req).toMatchObject({ method: 'POST', path: '/v1/payment_intents' });
      expect(req!.headers.authorization).toBe('Bearer sk_test_servidor_simulado');
      expect(req!.headers['idempotency-key']).toBe('charge-p1');
      expect(req!.headers['stripe-account']).toBeUndefined();
      expect(Object.fromEntries(new URLSearchParams(req!.body))).toEqual({
        amount: '12100',
        currency: 'eur',
        customer: 'cus_1',
        payment_method: 'pm_1',
        'payment_method_types[0]': 'card',
        description: 'Factura 1',
        'metadata[paymentId]': 'p1',
        off_session: 'true',
        confirm: 'true',
      });
    });

    it('en la cuenta del negocio: con su cuenta y la comisión', async () => {
      gateway.reply(intent('processing'));
      const res = await stripe().charge({
        ...CHARGE,
        paymentMethodType: 'sepa_debit',
        stripeAccount: 'acct_1',
        applicationFeeCents: 242,
      });
      expect(res.status).toBe('processing');
      const [req] = gateway.requests;
      expect(req!.headers['stripe-account']).toBe('acct_1');
      const body = new URLSearchParams(req!.body);
      expect(body.get('application_fee_amount')).toBe('242');
      expect(body.get('payment_method_types[0]')).toBe('sepa_debit');
    });

    it('tarjeta rechazada: fallido, con el cobro y el motivo de Stripe', async () => {
      gateway.reply(
        stripeError(402, {
          type: 'card_error',
          code: 'card_declined',
          message: 'Your card was declined.',
          payment_intent: { id: 'pi_1' },
        }),
      );
      expect(await stripe().charge(CHARGE)).toMatchObject({
        status: 'failed',
        failureReason: 'Your card was declined.',
      });
      expect(gateway.requests).toHaveLength(1);
    });

    it('pide autenticación: ni cobrado ni fallido, con el secreto para confirmarlo', async () => {
      gateway.reply(intent('requires_action', { client_secret: 'pi_1_secret' }));
      expect(await stripe().charge(CHARGE)).toEqual({
        gatewayPaymentId: 'pi_1',
        status: 'requires_action',
        clientSecret: 'pi_1_secret',
      });
    });

    it.each<[string, GatewayReply]>([
      ['5xx', stripeError(500, { type: 'api_error', message: 'Internal' })],
      ['clave en uso por otra petición (409)', stripeError(409, { type: 'idempotency_error' })],
      ['5xx de un intermediario', { status: 502, text: HTML_ERROR }],
      ['200 ilegible', { status: 200, text: HTML_ERROR }],
      ['conexión cortada', 'cut'],
    ])('%s: no se sabe si se cobró', async (_name, reply) => {
      gateway.reply(reply);
      expect(await stripe().charge(CHARGE)).toEqual({
        gatewayPaymentId: '',
        status: 'unknown',
        failureReason: 'stripe_unreachable',
      });
      // El SDK puede repetir la petición: siempre con la misma clave.
      expect(new Set(keys())).toEqual(new Set(['charge-p1']));
    });

    it('sin respuesta: no se sabe', async () => {
      gateway.reply('hang');
      expect((await stripe(150).charge(CHARGE)).status).toBe('unknown');
      expect(new Set(keys())).toEqual(new Set(['charge-p1']));
    });

    it('cortado tras cobrar: el SDK repite con la misma clave y hay un solo cobro', async () => {
      const created = new Set<string>();
      gateway.reply((req) => {
        const key = String(req.headers['idempotency-key']);
        const repeated = created.has(key);
        created.add(key);
        return repeated ? intent('succeeded') : 'cut';
      });
      expect(await stripe().charge(CHARGE)).toEqual({
        gatewayPaymentId: 'pi_1',
        status: 'succeeded',
      });
      expect(gateway.requests.length).toBeGreaterThan(1);
      expect([...created]).toEqual(['charge-p1']);
    });

    it.each<[string, GatewayReply]>([
      ['5xx con un JSON sin `error`', { status: 503, json: { message: 'upstream' } }],
      ['200 sin el cobro', { status: 200, json: {} }],
      ['estado que no conocemos', intent('requires_capture')],
    ])('%s: no cuenta como rechazo', async (_name, reply) => {
      gateway.reply(reply);
      expect((await stripe().charge(CHARGE)).status).toBe('unknown');
    });

    it('200 con null: no se sabe', async () => {
      gateway.reply({ status: 200, json: null });
      expect((await stripe().charge(CHARGE)).status).toBe('unknown');
    });

    const rateLimit = stripeError(429, { type: 'invalid_request_error', message: 'x' });

    it('límite de peticiones a la primera: fallido, no se hizo nada', async () => {
      gateway.reply(rateLimit);
      expect((await stripe().charge(CHARGE)).status).toBe('failed');
    });

    it.each<[string, GatewayReply]>([
      ['límite de peticiones', rateLimit],
      ['credenciales', stripeError(401, { type: 'invalid_request_error', message: 'x' })],
    ])('cortado tras cobrar y %s al repetir: no se sabe', async (_name, reply) => {
      gateway.replyInOrder('cut', reply);
      expect((await stripe().charge(CHARGE)).status).toBe('unknown');
      expect(gateway.requests).toHaveLength(2);
    });

    it('cortado y tarjeta rechazada al repetir: es la respuesta, fallido', async () => {
      gateway.replyInOrder(
        'cut',
        stripeError(402, { type: 'card_error', message: 'Your card was declined.' }),
      );
      expect((await stripe().charge(CHARGE)).status).toBe('failed');
    });
  });

  describe('consulta de un cobro perdido', () => {
    it.each<[GatewayReply, string]>([
      [intent('canceled'), 'failed'],
      [intent('estado_nuevo'), 'processing'],
    ])('%j → %s', async (reply, status) => {
      gateway.reply(reply);
      const found = await stripe().findCharge({ paymentId: 'p1', gatewayPaymentId: 'pi_1' });
      expect(found!.status).toBe(status);
    });

    it('una respuesta sin el cobro lanza', async () => {
      gateway.reply({ status: 200, json: {} });
      await expect(
        stripe().findCharge({ paymentId: 'p1', gatewayPaymentId: 'pi_1' }),
      ).rejects.toThrow();
    });

    const find = () => stripe().findCharge({ paymentId: 'p1', gatewayPaymentId: null });

    it('lo busca por nuestro pago; sin resultados, null', async () => {
      gateway.reply({ status: 200, json: { object: 'search_result', data: [] } });
      expect(
        await stripe().findCharge({
          paymentId: '0a1b2c3d-0000-7000-8000-000000000001',
          gatewayPaymentId: null,
        }),
      ).toBeNull();
      const url = new URL(gateway.requests[0]!.path, 'http://x');
      expect(url.pathname).toBe('/v1/payment_intents/search');
      expect(url.searchParams.get('query')).toBe(
        "metadata['paymentId']:'0a1b2c3d-0000-7000-8000-000000000001'",
      );
    });

    it.each<GatewayReply>(['cut', stripeError(500, { type: 'api_error' })])(
      'sin una respuesta clara (%j) lanza: no equivale a «no existe»',
      async (reply) => {
        gateway.reply(reply);
        await expect(find()).rejects.toThrow();
      },
    );
  });

  describe('devolución', () => {
    const refund = () =>
      stripe().refund({
        gatewayPaymentId: 'pi_1',
        amountCents: 5000,
        idempotencyKey: 'refund-p1-5000',
        stripeAccount: 'acct_1',
        applicationFeeRefundCents: 100,
      });
    const refunded = { status: 200, json: { id: 're_1', status: 'succeeded' } };

    it('hecha: devuelve el dinero en la cuenta del negocio y la comisión aparte', async () => {
      gateway.replyInOrder(
        refunded,
        {
          status: 200,
          json: { id: 'pi_1', latest_charge: { id: 'ch_1', application_fee: 'fee_1' } },
        },
        { status: 200, json: { id: 'fr_1', amount: 100 } },
      );
      expect(await refund()).toEqual({
        gatewayRefundId: 're_1',
        status: 'succeeded',
        applicationFeeRefundedCents: 100,
      });
      const [money, , fee] = gateway.requests;
      expect(money!.path).toBe('/v1/refunds');
      expect(money!.headers).toMatchObject({
        'idempotency-key': 'refund-p1-5000',
        'stripe-account': 'acct_1',
      });
      expect(new URLSearchParams(money!.body).get('refund_application_fee')).toBe('false');
      expect(fee!.path).toBe('/v1/application_fees/fee_1/refunds');
      expect(fee!.headers['idempotency-key']).toBe('refund-p1-5000-fee');
      expect(fee!.headers['stripe-account']).toBeUndefined();
    });

    it('hecha pero con la comisión sin devolver: el dinero cuenta y avisa', async () => {
      gateway.replyInOrder(refunded, stripeError(500, { type: 'api_error' }));
      expect(await refund()).toMatchObject({
        gatewayRefundId: 're_1',
        status: 'succeeded',
        applicationFeeRefundFailed: true,
      });
    });

    it('negada por Stripe: fallida', async () => {
      gateway.reply(
        stripeError(400, { type: 'invalid_request_error', message: 'already refunded' }),
      );
      expect((await refund()).status).toBe('failed');
      expect(gateway.requests).toHaveLength(1);
    });

    it.each<GatewayReply>([
      stripeError(500, { type: 'api_error' }),
      { status: 200, text: HTML_ERROR },
      { status: 200, json: {} },
      'cut',
    ])('sin respuesta clara (%j): no se sabe si se hizo', async (reply) => {
      gateway.reply(reply);
      expect((await refund()).status).toBe('unknown');
      expect(new Set(keys())).toEqual(new Set(['refund-p1-5000']));
    });

    describe('repetir una de la que no se supo nada', () => {
      const repeat = () =>
        stripe().refund({
          gatewayPaymentId: 'pi_1',
          amountCents: 5000,
          idempotencyKey: 'refund-p1-5000',
          checkExisting: true,
        });

      it('estaba hecha: la adopta sin pedir otra', async () => {
        gateway.reply({
          status: 200,
          json: {
            data: [
              { id: 're_0', status: 'succeeded', metadata: {} },
              { id: 're_1', status: 'succeeded', metadata: { refundKey: 'refund-p1-5000' } },
            ],
          },
        });
        expect(await repeat()).toMatchObject({ gatewayRefundId: 're_1', status: 'succeeded' });
        expect(gateway.requests.map((r) => r.method)).toEqual(['GET']);
      });

      it('no estaba hecha: la pide con la misma clave', async () => {
        gateway.reply((req) =>
          req.method === 'GET' ? { status: 200, json: { data: [] } } : refunded,
        );
        expect((await repeat()).status).toBe('succeeded');
        const last = gateway.requests.at(-1)!;
        expect(last.headers['idempotency-key']).toBe('refund-p1-5000');
        expect(new URLSearchParams(last.body).get('metadata[refundKey]')).toBe('refund-p1-5000');
      });

      it.each<GatewayReply>([
        stripeError(401, { type: 'invalid_request_error' }),
        { status: 200, json: {} },
      ])('no se puede comprobar (%j): sigue sin saberse y no pide otra', async (reply) => {
        gateway.reply(reply);
        expect((await repeat()).status).toBe('unknown');
        expect(gateway.requests.map((r) => r.method)).toEqual(['GET']);
      });
    });
  });

  describe('cuentas de los negocios (Connect)', () => {
    const connect = () => {
      const client = new StripeConnectClient(config);
      pointToFake(client.sdk);
      return client;
    };

    it('lee si la cuenta puede cobrar', async () => {
      gateway.reply({
        status: 200,
        json: {
          id: 'acct_1',
          charges_enabled: true,
          payouts_enabled: false,
          details_submitted: true,
          requirements: { currently_due: ['external_account'], disabled_reason: null },
        },
      });
      expect(await connect().retrieveAccount('acct_1')).toEqual({
        chargesEnabled: true,
        payoutsEnabled: false,
        detailsSubmitted: true,
        requirementsDue: ['external_account'],
        disabledReason: null,
      });
      expect(gateway.requests[0]!.path).toBe('/v1/accounts/acct_1');
    });

    it('una respuesta sin datos no activa los cobros', async () => {
      gateway.reply({ status: 200, json: {} });
      expect((await connect().retrieveAccount('acct_1')).chargesEnabled).toBe(false);
    });

    it.each<GatewayReply>([
      stripeError(403, { type: 'invalid_request_error', message: 'no access' }),
      stripeError(500, { type: 'api_error' }),
      { status: 200, text: HTML_ERROR },
      'cut',
    ])('sin acceso o sin respuesta (%j): lanza', async (reply) => {
      gateway.reply(reply);
      await expect(connect().retrieveAccount('acct_1')).rejects.toThrow();
    });
  });
});
