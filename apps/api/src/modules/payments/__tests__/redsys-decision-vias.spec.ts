/**
 * Qué hace hoy cada TPV (el de los negocios y el de la plataforma) ante el
 * aviso del banco y ante la respuesta a un cobro con tarjeta guardada. Las dos
 * vías se prueban por sus servicios, sobre una orden en memoria.
 */
import * as dueModule from '../../billing-saas/platform-due';
import { PlatformRedsysService } from '../../billing-saas/platform-redsys/platform-redsys.service';
import { RedsysChargeService } from '../redsys/redsys-charge.service';
import { RedsysOrdersService } from '../redsys/redsys-orders.service';
import { encodeMerchantParameters, signRequest } from '../redsys/redsys-signature';
import { RedsysService } from '../redsys/redsys.service';

const KEY = Buffer.alloc(24, 7).toString('base64');
const CFG = {
  enabled: true,
  cardOnFileEnabled: true,
  merchantCode: '999008881',
  terminal: '1',
  environment: 'test' as const,
  secretKey: KEY,
};
const ORDER = '1234abcdef12';
const AMOUNT = 12100;

interface Row {
  order: string;
  tenantId: string;
  invoiceId: string;
  amountCents: number;
  status: string;
  kind: string;
  applyingAt: Date | null;
  createdAt: Date;
  saveCard: boolean;
}

function row(status: string, extra: Partial<Row> = {}): Row {
  return {
    order: ORDER,
    tenantId: 't1',
    invoiceId: 'f1',
    amountCents: AMOUNT,
    status,
    kind: 'redirect',
    applyingAt: null,
    createdAt: new Date(),
    saveCard: false,
    ...extra,
  };
}

/** La tabla de órdenes: `updateMany` solo cambia si la fila cumple el filtro. */
function table(current: Row) {
  return {
    findUnique: async () => ({ ...current }),
    update: async ({ data }: { data: Partial<Row> }) => Object.assign(current, data),
    updateMany: async ({
      where,
      data,
    }: {
      where: { status?: string | { in: string[] }; applyingAt?: { lt: Date } };
      data: Partial<Row>;
    }) => {
      const { status, applyingAt } = where;
      if (typeof status === 'string' && current.status !== status) return { count: 0 };
      if (typeof status === 'object' && !status.in.includes(current.status)) return { count: 0 };
      if (applyingAt && !(current.applyingAt && current.applyingAt < applyingAt.lt)) {
        return { count: 0 };
      }
      Object.assign(current, data);
      return { count: 1 };
    },
  };
}

type Notice = 'approved' | 'denied' | 'mismatch';

function notification(notice: Notice) {
  const mp = encodeMerchantParameters({
    Ds_Order: ORDER,
    Ds_Response: notice === 'denied' ? '0190' : '0000',
    Ds_Amount: notice === 'mismatch' ? '100' : String(AMOUNT),
  });
  return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, ORDER, KEY) };
}

async function tenantNotice(current: Row, notice: Notice) {
  const redsysOrder = table(current);
  const prisma = {
    withTenant: async (fn: (tx: unknown) => unknown) => fn({ redsysOrder }),
  };
  const orders = new RedsysOrdersService(prisma as never, {} as never, {} as never);
  const apply = jest.spyOn(orders, 'apply').mockResolvedValue(true);
  const review = jest.spyOn(orders, 'notifyReview').mockResolvedValue(undefined);
  const afterDenial = jest.spyOn(orders, 'notifyApprovedAfterDenial').mockResolvedValue(undefined);
  const service = new RedsysService(
    { redsysOrder, payment: { count: async () => 0 } } as never,
    prisma as never,
    { getResolved: async () => CFG } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    orders,
    {} as never,
  );
  await service.handleNotification(notification(notice));
  return {
    status: current.status,
    applied: apply.mock.calls.length,
    review: review.mock.calls.length + afterDenial.mock.calls.length,
  };
}

async function platformNotice(current: Row, notice: Notice) {
  const platformRedsysOrder = table(current);
  const service = new PlatformRedsysService(
    {
      platformRedsysOrder,
      tenant: { findUnique: async () => ({ status: 'active', deletedAt: null }) },
    } as never,
    {} as never,
    { get: () => 'https://api.example' } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const inner = service as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  jest.spyOn(service, 'resolved').mockResolvedValue(CFG as never);
  jest.spyOn(inner, 'recordNotification').mockResolvedValue(undefined);
  const record = jest.spyOn(inner, 'recordPayment').mockResolvedValue(true);
  const review = jest.spyOn(inner, 'notifyReview').mockResolvedValue(undefined);
  const autoFail = jest.spyOn(inner, 'autoChargeFailed').mockResolvedValue(undefined);
  await service.handleNotification(notification(notice));
  return {
    status: current.status,
    recorded: record.mock.calls.length,
    review: review.mock.calls.length,
    autoFail: autoFail.mock.calls.length,
  };
}

describe('Redsys de los negocios: aviso del banco según el estado de la orden', () => {
  // [estado, aviso, estado final, se aplica, se avisa al equipo]
  const cases: [string, Notice, string, number, number][] = [
    ...['pending', 'charging', 'expired', 'replaced', 'review'].map(
      (s): [string, Notice, string, number, number] => [s, 'approved', 'applying', 1, 0],
    ),
    // Aprobado sobre denegado: se aplica y se avisa.
    ['failed', 'approved', 'applying', 1, 1],
    ['applying', 'approved', 'applying', 0, 0],
    ['paid', 'approved', 'paid', 0, 0],
    ...['pending', 'charging', 'expired', 'replaced'].map(
      (s): [string, Notice, string, number, number] => [s, 'denied', 'failed', 0, 0],
    ),
    ...['failed', 'review', 'applying', 'paid'].map(
      (s): [string, Notice, string, number, number] => [s, 'denied', s, 0, 0],
    ),
    ...['pending', 'charging', 'expired', 'replaced', 'failed'].map(
      (s): [string, Notice, string, number, number] => [s, 'mismatch', 'review', 0, 1],
    ),
    ['review', 'mismatch', 'review', 0, 1],
    ['applying', 'mismatch', 'applying', 0, 1],
    // Pagada y el reenvío no cuadra: sigue pagada y se avisa.
    ['paid', 'mismatch', 'paid', 0, 1],
  ];
  it.each(cases)('%s + %s → %s', async (from, notice, status, applied, review) => {
    expect(await tenantNotice(row(from), notice)).toEqual({ status, applied, review });
  });

  it('un reenvío de una orden pagada que no se puede comprobar no lanza', async () => {
    const current = row('paid', { amountCents: AMOUNT });
    const service = new RedsysService(
      { redsysOrder: table(current) } as never,
      {} as never,
      {
        getResolved: async () => {
          throw new Error('clave ilegible');
        },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(service.handleNotification(notification('approved'))).resolves.toBeUndefined();
    expect(current.status).toBe('paid');
  });

  it('una orden que se quedó aplicándose se retoma con otro aviso aprobado', async () => {
    const stale = row('applying', { applyingAt: new Date(Date.now() - 3_600_000) });
    expect(await tenantNotice(stale, 'approved')).toMatchObject({ applied: 1 });
  });
});

describe('Redsys de la plataforma: aviso del banco según el estado del pedido', () => {
  // [estado, aviso, estado final, se registra el pago, se avisa al super admin]
  const cases: [string, Notice, string, number, number][] = [
    ['pending', 'approved', 'paid', 1, 0],
    ['replaced', 'approved', 'paid', 1, 0],
    ['charging', 'approved', 'paid', 1, 0],
    ['failed', 'approved', 'paid', 1, 1],
    ['paid', 'approved', 'paid', 0, 0],
    ['pending', 'denied', 'failed', 0, 0],
    ['replaced', 'denied', 'failed', 0, 0],
    ['charging', 'denied', 'failed', 0, 0],
    ['failed', 'denied', 'failed', 0, 0],
    ['paid', 'denied', 'paid', 0, 0],
    ['pending', 'mismatch', 'pending', 0, 1],
    ['charging', 'mismatch', 'charging', 0, 1],
    ['failed', 'mismatch', 'failed', 0, 1],
    ['paid', 'mismatch', 'paid', 0, 1],
  ];
  it.each(cases)('%s + %s → %s', async (from, notice, status, recorded, review) => {
    expect(await platformNotice(row(from), notice)).toEqual({
      status,
      recorded,
      review,
      autoFail: 0,
    });
  });

  it('un cobro automático denegado cuenta como intento fallido', async () => {
    const result = await platformNotice(row('charging', { kind: 'auto' }), 'denied');
    expect(result).toMatchObject({ status: 'failed', autoFail: 1 });
  });
});

/** Lo que devuelve el banco (por HTTP) a un cobro con tarjeta guardada. */
function bankAnswers(body: (order: string) => unknown) {
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    const sent = JSON.parse(String(init?.body)) as { Ds_MerchantParameters: string };
    const { DS_MERCHANT_ORDER: order } = JSON.parse(
      Buffer.from(sent.Ds_MerchantParameters, 'base64').toString('utf8'),
    ) as { DS_MERCHANT_ORDER: string };
    const answer = body(order);
    return { json: async () => answer } as Response;
  });
}

const signed =
  (params: Record<string, string>, key = KEY) =>
  (order: string) => {
    const mp = encodeMerchantParameters({ Ds_Order: order, ...params });
    return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, order, key) };
  };

async function tenantCharge(body: (order: string) => unknown) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const service = new RedsysChargeService(
    { getResolved: async () => CFG } as never,
    {
      redsysOrder: { create: jest.fn(), updateMany },
      payment: { updateMany: jest.fn() },
    } as never,
    { get: () => 'https://api.example' } as never,
  );
  (service as unknown as { stub: boolean }).stub = false;
  bankAnswers(body);
  const result = await service.charge({
    tenantId: 't1',
    invoiceId: 'f1',
    identifier: 'ref',
    cofTxnId: null,
    amountCents: AMOUNT,
    description: 'Factura 1',
  });
  return {
    status: result.status,
    reason: result.failureReason ?? null,
    order: updateMany.mock.calls[0]?.[0].data.status ?? null,
  };
}

async function platformCharge(body: (order: string) => unknown) {
  const service = new PlatformRedsysService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  bankAnswers(body);
  const call = (
    service as unknown as {
      callRest: (cfg: unknown, params: Record<string, string>) => Promise<unknown>;
    }
  ).callRest.bind(service);
  return call(CFG, { DS_MERCHANT_ORDER: ORDER, DS_MERCHANT_AMOUNT: String(AMOUNT) });
}

const unreadable = () => ({ Ds_MerchantParameters: 'no-es-base64-json', Ds_Signature: 'x' });

describe('Redsys: respuesta del banco a un cobro con tarjeta guardada', () => {
  afterEach(() => jest.restoreAllMocks());

  // [caso, respuesta, negocios: resultado / motivo / orden, plataforma: aprobado / código]
  const cases: [
    string,
    (order: string) => unknown,
    [string, string | null, string | null],
    [boolean | null, string],
  ][] = [
    [
      'aprobada',
      signed({ Ds_Response: '0000', Ds_Amount: '12100' }),
      ['succeeded', null, 'applying'],
      [true, '0000'],
    ],
    [
      'denegada',
      signed({ Ds_Response: '0190' }),
      ['failed', 'Denegada por el banco (0190)', 'failed'],
      [false, '0190'],
    ],
    [
      'con código de error',
      () => ({ errorCode: 'SIS0051' }),
      ['failed', 'Redsys SIS0051', null],
      [false, 'SIS0051'],
    ],
    ['sin parámetros', () => ({}), ['unknown', 'redsys_invalid_response', null], [null, '']],
    [
      'con la firma de otra clave',
      signed({ Ds_Response: '0000' }, Buffer.alloc(24, 9).toString('base64')),
      ['unknown', 'redsys_invalid_signature', null],
      [null, ''],
    ],
    [
      'sin código de respuesta',
      signed({}),
      ['unknown', 'redsys_invalid_response', null],
      [null, ''],
    ],
    [
      'con un código que no es de 4 cifras',
      signed({ Ds_Response: '0x10' }),
      ['unknown', 'redsys_invalid_response', null],
      [null, '0x10'],
    ],
    [
      'aprobada por otro importe',
      signed({ Ds_Response: '0000', Ds_Amount: '100' }),
      ['unknown', 'redsys_mismatch', 'review'],
      [null, '0000'],
    ],
  ];

  it.each(cases)('%s', async (_name, body, [status, reason, order], [approved, dsResponse]) => {
    expect(await tenantCharge(body)).toEqual({ status, reason, order });
    expect(await platformCharge(body)).toMatchObject({ approved, dsResponse });
  });

  it.each([
    ['ilegible', unreadable],
    ['con el cuerpo vacío (null)', () => null],
  ])('%s: las dos vías la dan por desconocida', async (_name, body) => {
    expect(await tenantCharge(body)).toEqual({
      status: 'unknown',
      reason: 'redsys_invalid_response',
      order: null,
    });
    expect(await platformCharge(body)).toMatchObject({ approved: null, dsResponse: '' });
  });

  it('plataforma, aprobada por otro importe: avisa ya y el pedido sigue en curso', async () => {
    const updateMany = jest.fn();
    const service = new PlatformRedsysService(
      {
        platformRedsysCard: {
          findUnique: async () => ({ identifierEncrypted: 'x', cofTxnId: null }),
        },
        platformRedsysOrder: {
          create: async ({ data }: { data: object }) => data,
          updateMany,
        },
      } as never,
      { decryptString: () => 'ref' } as never,
      { get: () => 'https://api.example' } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    (service as unknown as { stub: boolean }).stub = false;
    const inner = service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    jest.spyOn(inner, 'dueFor').mockResolvedValue({ coupon: null });
    const review = jest.spyOn(inner, 'notifyReview').mockResolvedValue(undefined);
    jest
      .spyOn(inner, 'callRest')
      .mockResolvedValue({ approved: null, dsResponse: '0000', mismatch: 'importe' });
    jest.spyOn(dueModule, 'chargeForPeriods').mockReturnValue({
      gross: 121,
      total: 121,
      discount: 0,
    } as never);
    await expect(service.chargeSavedCard('t1', CFG as never)).resolves.toBe('unknown');
    expect(review).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
