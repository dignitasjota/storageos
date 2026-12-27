import { GoCardlessChargeService } from '../gocardless-charge.service';
import { GoCardlessClient } from '../gocardless-client';

import type { GoCardlessSettingsService } from '../gocardless-settings.service';

/** Respuestas reales de la API de GoCardless, con `fetch` sustituido. */
describe('GoCardless: resultado de crear un cobro', () => {
  const env = process.env.NODE_ENV;
  let fetchMock: jest.SpyInstance;

  beforeAll(() => {
    // Sin esto el cliente va en modo simulado y no llama a `fetch`.
    process.env.NODE_ENV = 'unit';
  });
  afterAll(() => {
    process.env.NODE_ENV = env;
  });
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  const settings = {
    getResolved: () =>
      Promise.resolve({
        accessToken: 'token',
        webhookSecret: '',
        environment: 'sandbox',
        enabled: true,
      }),
  } as unknown as GoCardlessSettingsService;

  const charge = () =>
    new GoCardlessChargeService(new GoCardlessClient(), settings).charge({
      tenantId: 't',
      mandateId: 'MD1',
      amountCents: 1000,
      currency: 'EUR',
      description: 'Factura',
      idempotencyKey: 'charge-p1',
    });

  const reply = (status: number, body: unknown) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  it('manda la clave de idempotencia del pago', async () => {
    fetchMock.mockResolvedValue(
      reply(201, { payments: { id: 'PM1', status: 'pending_submission' } }),
    );
    await expect(charge()).resolves.toEqual({ gatewayPaymentId: 'PM1', status: 'processing' });
    expect(fetchMock.mock.calls[0]![1].headers['Idempotency-Key']).toBe('charge-p1');
  });

  it.each([
    ['tiempo agotado', () => Promise.reject(new DOMException('timeout', 'TimeoutError'))],
    ['corte de red', () => Promise.reject(new TypeError('fetch failed'))],
    ['error del servidor', () => Promise.resolve(reply(500, { error: { message: 'boom' } }))],
    ['página de error', () => Promise.resolve(reply(502, '<html>Bad gateway</html>'))],
    ['respuesta ilegible', () => Promise.resolve(reply(201, '{"payme'))],
  ])('%s: no se sabe si cobró', async (_name, respond) => {
    fetchMock.mockImplementation(respond);
    await expect(charge()).resolves.toEqual({ gatewayPaymentId: '', status: 'unknown' });
  });

  it('rechazo de GoCardless: fallido', async () => {
    fetchMock.mockResolvedValue(reply(422, { error: { message: 'Mandate is cancelled' } }));
    await expect(charge()).resolves.toMatchObject({ status: 'failed', gatewayPaymentId: '' });
  });

  const conflict = {
    error: {
      message: 'A resource has already been created with this idempotency key',
      errors: [
        {
          reason: 'idempotent_creation_conflict',
          links: { conflicting_resource_id: 'PM9' },
        },
      ],
    },
  };

  it('clave ya usada: devuelve el cobro que se creó con ella', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(409, conflict))
      .mockResolvedValueOnce(reply(200, { payments: { id: 'PM9', status: 'submitted' } }));
    await expect(charge()).resolves.toEqual({ gatewayPaymentId: 'PM9', status: 'processing' });
  });

  it('clave ya usada y sin poder leer el cobro: no se sabe', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(409, conflict))
      .mockResolvedValueOnce(reply(503, 'mantenimiento'));
    await expect(charge()).resolves.toMatchObject({ status: 'unknown' });
  });

  it('busca un pago nuestro en todas las páginas de cobros del mandato', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { mandates: { id: 'MD1', status: 'active' } }))
      .mockResolvedValueOnce(
        reply(200, {
          payments: [{ id: 'PM1', status: 'confirmed', metadata: { paymentId: 'otro' } }],
          meta: { cursors: { after: 'PM1' } },
        }),
      )
      .mockResolvedValueOnce(
        reply(200, {
          payments: [{ id: 'PM2', status: 'confirmed', metadata: { paymentId: 'p1' } }],
          meta: { cursors: { after: null } },
        }),
      );
    const found = await new GoCardlessChargeService(
      new GoCardlessClient(),
      settings,
    ).findByPaymentId({
      tenantId: 't',
      paymentId: 'p1',
      mandateId: 'MD1',
      since: new Date('2026-10-01T00:00:00Z'),
    });
    expect(found).toMatchObject({ gatewayPaymentId: 'PM2', status: 'succeeded' });
    expect(fetchMock.mock.calls[2]![0]).toContain('after=PM1');
  });
});
