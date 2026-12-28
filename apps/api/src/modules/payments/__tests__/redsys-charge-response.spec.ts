import { RedsysChargeService } from '../redsys/redsys-charge.service';
import { encodeMerchantParameters, signRequest } from '../redsys/redsys-signature';

const KEY = Buffer.alloc(24, 7).toString('base64');

/** El banco responde a un cobro con tarjeta guardada con los datos indicados. */
async function charge(response: Record<string, string>) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const service = new RedsysChargeService(
    {
      getResolved: async () => ({
        enabled: true,
        cardOnFileEnabled: true,
        merchantCode: '999008881',
        terminal: '1',
        environment: 'test',
        secretKey: KEY,
      }),
    } as never,
    {
      redsysOrder: { create: jest.fn(), updateMany },
      payment: { updateMany: jest.fn() },
    } as never,
    { get: () => 'https://api.example' } as never,
  );
  (service as unknown as { stub: boolean }).stub = false;
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    const sent = JSON.parse(String(init?.body)) as { Ds_MerchantParameters: string };
    const { DS_MERCHANT_ORDER: order } = JSON.parse(
      Buffer.from(sent.Ds_MerchantParameters, 'base64').toString('utf8'),
    ) as { DS_MERCHANT_ORDER: string };
    const mp = encodeMerchantParameters({ Ds_Order: order, ...response });
    return {
      json: async () => ({ Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, order, KEY) }),
    } as Response;
  });
  const result = await service.charge({
    tenantId: 't1',
    invoiceId: 'f1',
    identifier: 'ref',
    cofTxnId: null,
    amountCents: 12100,
    description: 'Factura 1',
  });
  return { result, data: updateMany.mock.calls[0]?.[0].data };
}

describe('Redsys: respuesta a un cobro con tarjeta guardada', () => {
  afterEach(() => jest.restoreAllMocks());

  it('aprobada: la orden queda aplicándose hasta que el cobro está en la factura', async () => {
    const { result, data } = await charge({ Ds_Response: '0000', Ds_Amount: '12100' });
    expect(result.status).toBe('succeeded');
    expect(data.status).toBe('applying');
  });

  it('aprobada por otro importe: ni cobrada ni fallida, y queda para revisar', async () => {
    const { result, data } = await charge({ Ds_Response: '0000', Ds_Amount: '100' });
    expect(result).toMatchObject({ status: 'unknown', failureReason: 'redsys_mismatch' });
    expect(data.status).toBe('review');
    expect(data.reviewReason).toContain('importe');
  });
});
