import { GoCardlessChargeService } from '../../src/modules/payments/gocardless/gocardless-charge.service';
import { GoCardlessClient } from '../../src/modules/payments/gocardless/gocardless-client';
import { FakeGateway, HTML_ERROR, type GatewayRequest } from '../helpers/fake-payment-gateway';

const HOST = 'api-sandbox.gocardless.com';
const gateway = new FakeGateway([HOST]);
const service = new GoCardlessChargeService(new GoCardlessClient(), {
  getResolved: async () => ({
    enabled: true,
    accessToken: 'token-prueba',
    environment: 'sandbox',
  }),
} as never);

const charge = () =>
  service.charge({
    tenantId: 't1',
    mandateId: 'MD1',
    amountCents: 12100,
    currency: 'EUR',
    description: 'Factura 1',
    metadata: { paymentId: 'p1' },
    idempotencyKey: 'charge-p1',
  });

const refund = () =>
  service.refund({
    tenantId: 't1',
    paymentId: 'PM1',
    amountCents: 5000,
    totalAmountConfirmationCents: 7000,
    idempotencyKey: 'refund-p1-7000',
  });

/** GoCardless de verdad: una clave repetida no crea otro cobro, dice cuál hay. */
function gocardlessWithMemory(lose: (attempt: number) => boolean) {
  const created = new Map<string, { id: string; status: string; metadata: unknown }>();
  let attempts = 0;
  gateway.reply((req: GatewayRequest) => {
    if (req.method === 'GET') {
      const found = [...created.values()].find((p) => req.path === `/payments/${p.id}`);
      return found ? { status: 200, json: { payments: found } } : { status: 404, json: {} };
    }
    // Sin clave, cada petición es un cobro nuevo.
    const key = String(req.headers['idempotency-key'] ?? `sin-clave-${created.size}`);
    const existing = created.get(key);
    if (existing) {
      return {
        status: 409,
        json: {
          error: {
            message: 'A resource has already been created with this idempotency key',
            code: 409,
            errors: [
              {
                reason: 'idempotent_creation_conflict',
                links: { conflicting_resource_id: existing.id },
              },
            ],
          },
        },
      };
    }
    const { metadata } = (JSON.parse(req.body) as { payments: { metadata: unknown } }).payments;
    const payment = { id: `PM${created.size + 1}`, status: 'pending_submission', metadata };
    created.set(key, payment);
    return lose(++attempts) ? 'cut' : { status: 201, json: { payments: payment } };
  });
  return created;
}

describe('GoCardless contra un servidor simulado', () => {
  beforeAll(() => gateway.start());
  afterAll(() => gateway.stop());
  afterEach(() => jest.restoreAllMocks());

  describe('cobro', () => {
    it('aceptado: queda en curso y la petición lleva el mandato, el importe y la clave', async () => {
      gateway.reply({
        status: 201,
        json: { payments: { id: 'PM1', status: 'pending_submission' } },
      });
      expect(await charge()).toEqual({ gatewayPaymentId: 'PM1', status: 'processing' });
      expect(gateway.requests).toHaveLength(1);
      const [req] = gateway.requests;
      expect(req).toMatchObject({ method: 'POST', host: HOST, path: '/payments' });
      expect(req!.headers).toMatchObject({
        authorization: 'Bearer token-prueba',
        'gocardless-version': '2015-07-06',
        'content-type': 'application/json',
        'idempotency-key': 'charge-p1',
      });
      expect(JSON.parse(req!.body)).toEqual({
        payments: {
          links: { mandate: 'MD1' },
          amount: 12100,
          currency: 'EUR',
          description: 'Factura 1',
          metadata: { paymentId: 'p1' },
        },
      });
    });

    it('rechazado por GoCardless (mandato cancelado): fallido, con su motivo', async () => {
      gateway.reply({
        status: 422,
        json: { error: { message: 'Mandate is cancelled', errors: [{ reason: 'mandate_x' }] } },
      });
      expect(await charge()).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining('Mandate is cancelled'),
      });
    });

    it.each([
      ['5xx con su error', { status: 500, json: { error: { message: 'Internal error' } } }],
      ['5xx de un intermediario', { status: 502, text: HTML_ERROR }],
      ['4xx que no es de GoCardless', { status: 403, text: HTML_ERROR }],
      ['conexión cortada', 'cut'],
      ['respuesta cortada a medias', 'cutBody'],
      ['200 ilegible', { status: 200, text: HTML_ERROR }],
      ['200 sin el cobro', { status: 200, json: {} }],
      ['200 con null', { status: 200, json: null }],
    ] as const)('%s: no se sabe si se creó, no es un rechazo', async (_name, reply) => {
      gateway.reply(reply);
      expect(await charge()).toEqual({ gatewayPaymentId: '', status: 'unknown' });
      expect(gateway.requests).toHaveLength(1);
    });

    it('sin respuesta en 15 s: no se sabe', async () => {
      gateway.shortTimeouts();
      gateway.reply('hang');
      expect(await charge()).toEqual({ gatewayPaymentId: '', status: 'unknown' });
      expect(gateway.askedTimeouts).toEqual([15_000]);
    });

    it('cortado tras crearse y repetido con la misma clave: el mismo cobro, no otro', async () => {
      const created = gocardlessWithMemory((attempt) => attempt === 1);
      expect((await charge()).status).toBe('unknown');
      expect(await charge()).toEqual({ gatewayPaymentId: 'PM1', status: 'processing' });
      expect(created.size).toBe(1);
    });

    it('la clave ya se usó y no se puede leer el cobro: no se sabe', async () => {
      gateway.reply((req) =>
        req.method === 'GET'
          ? { status: 503, text: '' }
          : {
              status: 409,
              json: {
                error: {
                  message: 'conflict',
                  errors: [
                    {
                      reason: 'idempotent_creation_conflict',
                      links: { conflicting_resource_id: 'PM1' },
                    },
                  ],
                },
              },
            },
      );
      expect((await charge()).status).toBe('unknown');
    });
  });

  describe('consulta de un cobro', () => {
    const find = () => service.findCharge({ tenantId: 't1', gatewayPaymentId: 'PM1' });

    it('404: GoCardless no lo conoce', async () => {
      gateway.reply({ status: 404, json: { error: { message: 'Resource not found' } } });
      expect(await find()).toBeNull();
    });

    it.each(['cut', { status: 500, text: '' }, { status: 200, json: {} }] as const)(
      'sin una respuesta clara (%j) lanza: no equivale a «no existe»',
      async (reply) => {
        gateway.reply(reply);
        await expect(find()).rejects.toThrow();
      },
    );

    it('busca por nuestro pago en todas las páginas del mandato', async () => {
      gateway.reply((req) => {
        if (req.path === '/mandates/MD1')
          return { status: 200, json: { mandates: { id: 'MD1', status: 'active' } } };
        return req.path.includes('after=CUR')
          ? {
              status: 200,
              json: {
                payments: [{ id: 'PM9', status: 'confirmed', metadata: { paymentId: 'p1' } }],
                meta: { cursors: { after: null } },
              },
            }
          : {
              status: 200,
              json: {
                payments: [{ id: 'PM8', status: 'failed' }],
                meta: { cursors: { after: 'CUR' } },
              },
            };
      });
      expect(
        await service.findByPaymentId({
          tenantId: 't1',
          paymentId: 'p1',
          mandateId: 'MD1',
          since: new Date('2026-12-01T00:00:00Z'),
        }),
      ).toMatchObject({ gatewayPaymentId: 'PM9', status: 'succeeded' });
      const params = new URLSearchParams(gateway.requests[1]!.path.split('?')[1]);
      expect(params.get('mandate')).toBe('MD1');
      expect(params.get('created_at[gte]')).toBe('2026-12-01T00:00:00.000Z');
    });
  });

  describe('devolución', () => {
    it('aceptada: en curso, con la confirmación del total y la clave', async () => {
      gateway.reply({ status: 201, json: { refunds: { id: 'RF1', status: 'submitted' } } });
      expect(await refund()).toEqual({ gatewayRefundId: 'RF1', status: 'processing' });
      const [req] = gateway.requests;
      expect(req!.path).toBe('/refunds');
      expect(req!.headers['idempotency-key']).toBe('refund-p1-7000');
      expect(JSON.parse(req!.body)).toEqual({
        refunds: {
          amount: 5000,
          total_amount_confirmation: 7000,
          links: { payment: 'PM1' },
          metadata: { refundKey: 'refund-p1-7000' },
        },
      });
    });

    it('rechazada por GoCardless: fallida', async () => {
      gateway.reply({ status: 422, json: { error: { message: 'refunds not enabled' } } });
      expect((await refund()).status).toBe('failed');
    });

    it.each(['cut', 'cutBody', { status: 500, text: '' }, { status: 200, json: {} }] as const)(
      'sin respuesta clara (%j): no se sabe si se hizo',
      async (reply) => {
        gateway.reply(reply);
        expect((await refund()).status).toBe('unknown');
        expect(gateway.requests).toHaveLength(1);
      },
    );

    const alreadyCreated = {
      status: 409,
      json: {
        error: {
          message: 'conflict',
          errors: [
            { reason: 'idempotent_creation_conflict', links: { conflicting_resource_id: 'RF1' } },
          ],
        },
      },
    } as const;

    it.each([
      ['y se lee', { status: 200, json: { refunds: { id: 'RF1', status: 'paid' } } }, 'succeeded'],
      ['y no se puede leer', { status: 500, text: '' }, 'processing'],
    ] as const)('la clave ya se usó %s: es la misma devolución', async (_name, read, status) => {
      gateway.reply((req) => (req.method === 'GET' ? read : alreadyCreated));
      expect(await refund()).toEqual({ gatewayRefundId: 'RF1', status });
    });

    describe('repetir una de la que no se supo nada', () => {
      const repeat = () =>
        service.refund({
          tenantId: 't1',
          paymentId: 'PM1',
          amountCents: 5000,
          totalAmountConfirmationCents: 7000,
          idempotencyKey: 'refund-p1-7000',
          checkExisting: true,
        });
      const list = (refunds: object[]) => ({ status: 200, json: { refunds } });

      it('estaba hecha: la adopta sin pedir otra', async () => {
        gateway.reply(
          list([
            { id: 'RF0', status: 'paid', metadata: { refundKey: 'refund-p1-2000' } },
            { id: 'RF1', status: 'submitted', metadata: { refundKey: 'refund-p1-7000' } },
          ]),
        );
        expect(await repeat()).toEqual({ gatewayRefundId: 'RF1', status: 'processing' });
        expect(gateway.requests.map((r) => r.method)).toEqual(['GET']);
        expect(gateway.requests[0]!.path).toBe('/refunds?payment=PM1&limit=500');
      });

      it('no estaba hecha: la pide con la misma clave', async () => {
        gateway.reply((req) =>
          req.method === 'GET'
            ? list([])
            : { status: 201, json: { refunds: { id: 'RF2', status: 'submitted' } } },
        );
        expect(await repeat()).toEqual({ gatewayRefundId: 'RF2', status: 'processing' });
        expect(gateway.requests[1]!.headers['idempotency-key']).toBe('refund-p1-7000');
      });

      it('no se puede comprobar: sigue sin saberse y no pide otra', async () => {
        gateway.reply({ status: 503, text: '' });
        expect((await repeat()).status).toBe('unknown');
        expect(gateway.requests.map((r) => r.method)).toEqual(['GET']);
      });
    });
  });
});
