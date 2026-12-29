import { RedsysOrdersService } from '../redsys/redsys-orders.service';
import { encodeMerchantParameters, signRequest } from '../redsys/redsys-signature';
import { RedsysService } from '../redsys/redsys.service';

const KEY = Buffer.alloc(24, 7).toString('base64');
const ORDER = '0001abcd1234';

function notification(response: string) {
  const mp = encodeMerchantParameters({ Ds_Order: ORDER, Ds_Response: response });
  return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, ORDER, KEY) };
}

/** Orden en memoria: `updateMany` respeta el filtro por estado, como la base. */
function setup(status: string) {
  const order = {
    order: ORDER,
    status,
    tenantId: 't1',
    invoiceId: 'f1',
    extraInvoiceIds: [],
    amountCents: 5000,
    payMethod: null,
    saveCard: false,
  };
  const markPaidManually = jest.fn().mockResolvedValue(undefined);
  const tx = {
    redsysOrder: {
      findUniqueOrThrow: async () => ({ ...order }),
      findFirst: async () => null,
      updateMany: jest.fn(async ({ where, data }) => {
        const allowed = where.status?.in ?? [where.status];
        if (where.applyingAt || !allowed.includes(order.status)) return { count: 0 };
        order.status = data.status;
        return { count: 1 };
      }),
    },
    payment: { findMany: async () => [] },
  };
  const prisma = { withTenant: async (fn: (t: unknown) => unknown) => fn(tx) } as never;
  const orders = new RedsysOrdersService(
    prisma,
    {} as never,
    { get: () => ({ markPaidManually, emitPaidEvent: jest.fn() }) } as never,
  );
  jest.spyOn(orders as never, 'split' as never).mockResolvedValue({
    parts: [{ doc: { id: 'f1', bundledWithInvoiceId: null }, cents: 5000 }],
    applied: [],
    leftoverCents: 0,
  } as never);
  const service = new RedsysService(
    {
      redsysOrder: { findUnique: async () => ({ ...order }) },
      payment: { count: async () => 0 },
    } as never,
    prisma,
    { getResolved: async () => ({ secretKey: KEY }) } as never,
    {} as never,
    { get: () => undefined } as never,
    {} as never,
    {} as never,
    orders,
    { emitAsync: jest.fn() } as never,
  );
  return { service, order, markPaidManually };
}

describe('Redsys: aviso aprobado tras uno denegado del mismo pedido', () => {
  it('aplica el cobro', async () => {
    const { service, order, markPaidManually } = setup('pending');
    await service.handleNotification(notification('0190'));
    await service.handleNotification(notification('0000'));
    expect(order.status).toBe('paid');
    expect(markPaidManually).toHaveBeenCalledTimes(1);
  });

  it('un denegado que llega después de otro no cambia nada', async () => {
    const { service, order, markPaidManually } = setup('failed');
    await service.handleNotification(notification('0190'));
    expect(order.status).toBe('failed');
    expect(markPaidManually).not.toHaveBeenCalled();
  });

  it('un aprobado repetido cobra una sola vez', async () => {
    const { service, markPaidManually } = setup('pending');
    await service.handleNotification(notification('0000'));
    await service.handleNotification(notification('0000'));
    expect(markPaidManually).toHaveBeenCalledTimes(1);
  });
});
