import { PlatformRedsysService } from '../../src/modules/billing-saas/platform-redsys/platform-redsys.service';
import { RedsysChargeService } from '../../src/modules/payments/redsys/redsys-charge.service';
import {
  decodeMerchantParameters,
  encodeMerchantParameters,
  signRequest,
} from '../../src/modules/payments/redsys/redsys-signature';
import {
  FakeGateway,
  HTML_ERROR,
  type GatewayReply,
  type GatewayRequest,
} from '../helpers/fake-payment-gateway';

const HOST = 'sis-t.redsys.es:25443';
const KEY = Buffer.alloc(24, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(24, 8).toString('base64');
const CFG = {
  enabled: true,
  cardOnFileEnabled: true,
  bizumEnabled: false,
  merchantCode: '999008881',
  terminal: '1',
  environment: 'test' as const,
  secretKey: KEY,
};
const AMOUNT = 12100;
const gateway = new FakeGateway([HOST]);

type Outcome = 'paid' | 'failed' | 'unknown';

const envelope = (req: GatewayRequest) =>
  JSON.parse(req.body) as Record<
    'Ds_SignatureVersion' | 'Ds_MerchantParameters' | 'Ds_Signature',
    string
  >;
const sentParams = (req: GatewayRequest) =>
  decodeMerchantParameters(envelope(req).Ds_MerchantParameters);

/** Respuesta firmada del banco sobre el pedido recibido. */
function bank(params: Record<string, string>, key = KEY) {
  return (req: GatewayRequest): GatewayReply => {
    const order = sentParams(req).DS_MERCHANT_ORDER!;
    const mp = encodeMerchantParameters({
      Ds_Order: order,
      Ds_Amount: String(AMOUNT),
      Ds_Currency: '978',
      Ds_MerchantCode: CFG.merchantCode,
      Ds_Terminal: CFG.terminal,
      ...params,
    });
    return {
      status: 200,
      json: {
        Ds_SignatureVersion: 'HMAC_SHA256_V1',
        Ds_MerchantParameters: mp,
        Ds_Signature: signRequest(mp, order, key),
      },
    };
  };
}

/** Tabla de pedidos mínima: lo que había anotado al llegar la petición. */
class Orders {
  rows: { order: string; status: string }[] = [];
  create = async ({ data }: { data: { order: string; status: string } }) => {
    this.rows.push({ ...data });
    return data;
  };
  updateMany = async ({ where, data }: { where: { status?: string }; data: object }) => {
    const row = this.rows.at(-1)!;
    if (where.status && row.status !== where.status) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  };
}

interface Client {
  orders: Orders;
  /** Cobra y dice qué decide el producto. */
  charge: () => Promise<Outcome>;
  notifyPath: string;
}

/** TPV de un negocio: cobro de una factura con la tarjeta guardada. */
function tenantClient(): Client {
  const orders = new Orders();
  const service = new RedsysChargeService(
    { getResolved: async () => CFG } as never,
    { redsysOrder: orders, payment: { updateMany: async () => ({ count: 1 }) } } as never,
    { get: () => 'https://api.example' } as never,
  );
  return {
    orders,
    notifyPath: '/webhooks/redsys',
    charge: async () => {
      const status = await service
        .charge({
          tenantId: 't1',
          invoiceId: 'f1',
          identifier: 'referencia-1',
          cofTxnId: 'cof-1',
          amountCents: AMOUNT,
          description: 'Factura 1',
          paymentIds: ['p1'],
        })
        .then((r) => r.status)
        // `PaymentsService.chargeInvoice` da por fallido el pago si esto lanza.
        .catch(() => 'failed');
      return status === 'succeeded' ? 'paid' : status === 'failed' ? 'failed' : 'unknown';
    },
  };
}

/** TPV de la plataforma: cobro de la cuota de un negocio. */
function platformClient(): Client {
  const orders = new Orders();
  const service = new PlatformRedsysService(
    {
      platformRedsysOrder: orders,
      platformRedsysCard: {
        findUnique: async () => ({ identifierEncrypted: 'referencia-1', cofTxnId: 'cof-1' }),
      },
    } as never,
    { decryptString: (value: string) => value } as never,
    { get: () => 'https://api.example' } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  // Lo de alrededor (deuda, registro del pago, avisos) tiene sus propias e2e.
  const inner = service as unknown as Record<string, unknown>;
  inner.dueFor = async () => ({ coupon: null, chargeSchedule: [], periodGross: AMOUNT / 100 });
  inner.recordPayment = async () => true;
  inner.autoChargeFailed = async () => undefined;
  return {
    orders,
    notifyPath: '/webhooks/redsys/platform',
    charge: () =>
      service
        .chargeSavedCard('t1', CFG)
        // Si lanza, el pedido sigue «cobrando» y la tarea diaria no lo repite.
        .catch(() => 'unknown' as const),
  };
}

describe('Redsys contra un servidor simulado', () => {
  beforeAll(() => gateway.start());
  afterAll(() => gateway.stop());
  afterEach(() => jest.restoreAllMocks());

  describe.each([
    ['TPV de un negocio', tenantClient],
    ['TPV de la plataforma', platformClient],
  ])('%s: cobro con la tarjeta guardada', (name, makeClient) => {
    it('aprobado: petición firmada, sin el cliente delante y con el pedido ya anotado', async () => {
      const client = makeClient();
      let statusOnArrival: string | undefined;
      gateway.reply((req) => {
        statusOnArrival = client.orders.rows[0]?.status;
        return bank({ Ds_Response: '0000' })(req);
      });
      expect(await client.charge()).toBe('paid');

      expect(gateway.requests).toHaveLength(1);
      const req = gateway.requests[0]!;
      expect(req).toMatchObject({
        method: 'POST',
        host: HOST,
        path: '/sis/rest/trataPeticionREST',
      });
      expect(req.headers['content-type']).toBe('application/json');
      const [order] = client.orders.rows;
      // Si la respuesta se pierde, el aviso del banco encuentra este pedido.
      expect(statusOnArrival).toBe('charging');
      expect(order!.order).toMatch(/^\d{4}[0-9a-f]{8}$/);
      expect(sentParams(req)).toMatchObject({
        DS_MERCHANT_AMOUNT: String(AMOUNT),
        DS_MERCHANT_ORDER: order!.order,
        DS_MERCHANT_MERCHANTCODE: CFG.merchantCode,
        DS_MERCHANT_TERMINAL: '1',
        DS_MERCHANT_CURRENCY: '978',
        DS_MERCHANT_TRANSACTIONTYPE: '0',
        DS_MERCHANT_IDENTIFIER: 'referencia-1',
        DS_MERCHANT_COF_TXNID: 'cof-1',
        DS_MERCHANT_COF_INI: 'N',
        DS_MERCHANT_COF_TYPE: 'R',
        DS_MERCHANT_EXCEP_SCA: 'MIT',
        DS_MERCHANT_DIRECTPAYMENT: 'true',
        DS_MERCHANT_MERCHANTURL: `https://api.example${client.notifyPath}`,
      });
      const { Ds_SignatureVersion, Ds_MerchantParameters, Ds_Signature } = envelope(req);
      expect(Ds_SignatureVersion).toBe('HMAC_SHA256_V1');
      expect(Ds_Signature).toBe(signRequest(Ds_MerchantParameters, order!.order, KEY));
    });

    it.each<[string, GatewayReply | ((req: GatewayRequest) => GatewayReply)]>([
      ['denegado por el banco', bank({ Ds_Response: '0190' })],
      ['petición rechazada por Redsys', { status: 200, json: { errorCode: 'SIS0042' } }],
    ])('%s: fallido', async (_name, reply) => {
      const client = makeClient();
      gateway.reply(reply);
      expect(await client.charge()).toBe('failed');
    });

    it.each<[string, GatewayReply | ((req: GatewayRequest) => GatewayReply)]>([
      ['5xx', { status: 500, text: HTML_ERROR }],
      ['5xx con JSON', { status: 503, json: { message: 'upstream' } }],
      ['conexión cortada', 'cut'],
      ['respuesta cortada a medias', 'cutBody'],
      ['200 ilegible', { status: 200, text: HTML_ERROR }],
      ['200 sin datos', { status: 200, json: {} }],
      ['firma de otra clave', bank({ Ds_Response: '0000' }, OTHER_KEY)],
      ['aprobado por otro importe', bank({ Ds_Response: '0000', Ds_Amount: '100' })],
    ])('%s: no se sabe si se cobró y no se repite solo', async (_name, reply) => {
      const client = makeClient();
      gateway.reply(reply);
      expect(await client.charge()).toBe('unknown');
      expect(gateway.requests).toHaveLength(1);
      expect(['charging', 'review']).toContain(client.orders.rows[0]!.status);
    });

    it('sin respuesta en 20 s: no se sabe', async () => {
      const client = makeClient();
      gateway.shortTimeouts();
      gateway.reply('hang');
      expect(await client.charge()).toBe('unknown');
      expect(gateway.askedTimeouts).toEqual([20_000]);
      expect(client.orders.rows[0]!.status).toBe('charging');
    });

    it('el aviso del banco llega antes que la respuesta: no se da por fallido', async () => {
      const client = makeClient();
      gateway.reply((req) => {
        client.orders.rows[0]!.status = 'paid';
        return bank({ Ds_Response: '0000' })(req);
      });
      expect(await client.charge()).not.toBe('failed');
      expect(client.orders.rows[0]!.status).toBe('paid');
    });

    it('cada cobro lleva su propio número de pedido', async () => {
      const client = makeClient();
      gateway.reply(bank({ Ds_Response: '0190' }));
      await client.charge();
      await client.charge();
      const [a, b] = gateway.requests.map((r) => sentParams(r).DS_MERCHANT_ORDER);
      expect(a).not.toBe(b);
    });

    // Fallo conocido solo en el TPV de los negocios: estas respuestas cuentan
    // como «fallido» sin que el banco lo haya dicho. La plataforma lo hace bien.
    const known = name === 'TPV de un negocio' ? it.failing : it;
    known.each<[string, GatewayReply | ((req: GatewayRequest) => GatewayReply)]>([
      ['respuesta firmada sin código', bank({})],
      ['200 con null', { status: 200, json: null }],
      [
        'datos firmados ilegibles',
        { status: 200, json: { Ds_MerchantParameters: 'bm8tanNvbg==', Ds_Signature: 'x' } },
      ],
    ])('%s: no se sabe', async (_name, reply) => {
      const client = makeClient();
      gateway.reply(reply);
      expect(await client.charge()).toBe('unknown');
    });
  });

  describe('«Probar TPV»', () => {
    const test = () =>
      new RedsysChargeService({} as never, {} as never, {} as never).testCredentials(CFG);

    it('pide una devolución de 0,01 € de un pedido que no existe', async () => {
      gateway.reply({ status: 200, json: { errorCode: 'SIS0054' } });
      expect(await test()).toMatchObject({ ok: true, status: 'ok' });
      expect(sentParams(gateway.requests[0]!)).toMatchObject({
        DS_MERCHANT_TRANSACTIONTYPE: '3',
        DS_MERCHANT_AMOUNT: '1',
      });
    });

    it.each<[string, GatewayReply]>([
      ['bad_key', { status: 200, json: { errorCode: 'SIS0042' } }],
      ['bad_merchant', { status: 200, json: { errorCode: 'SIS0026' } }],
      ['unknown', { status: 200, json: { errorCode: 'SIS9999' } }],
      ['unknown', { status: 200, json: {} }],
      ['unreachable', { status: 502, text: HTML_ERROR }],
      ['unreachable', 'cut'],
    ])('%s (%j): nunca dice que está bien', async (status, reply) => {
      gateway.reply(reply);
      expect(await test()).toMatchObject({ ok: false, status });
    });
  });
});
