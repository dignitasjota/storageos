import { createHmac } from 'node:crypto';

import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { GoCardlessClient } from '../src/modules/payments/gocardless/gocardless-client';
import { StaleChargesService } from '../src/modules/payments/stale-charges.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 24 * 60 * 60 * 1000;
const SECRET = 'whsec_stuck_123456';

describe('Cobros en curso sin resolver (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let client: GoCardlessClient;
  let stale: StaleChargesService;
  let n = 0;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    client = app.get(GoCardlessClient);
    stale = app.get(StaleChargesService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** Negocio con GoCardless, un inquilino con mandato y una factura de 121 €. */
  async function setup(suffix: string) {
    const owner = await registerVerifiedUser(app, `stuck-${suffix}`);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `stuck-${suffix}@e2e.local`,
    });
    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_stuck_123456',
      webhookSecret: SECRET,
      environment: 'sandbox',
      enabled: true,
    });
    const start = await request(app.getHttpServer())
      .post('/settings/gocardless/mandate/start')
      .set(auth)
      .send({ customerId });
    await request(app.getHttpServer())
      .post('/settings/gocardless/mandate/complete')
      .set(auth)
      .send({ customerId, billingRequestId: start.body.billingRequestId })
      .expect(200);
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);

    const charge = () =>
      request(app.getHttpServer())
        .post(`/payments/invoices/${invoiceId}/charge`)
        .set(auth)
        .send({});
    const invoice = async () =>
      (await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth)).body as {
        status: string;
        amountPaid: number;
      };
    const payments = () =>
      admin.payment.findMany({ where: { invoiceId }, orderBy: { createdAt: 'asc' } });
    const webhook = async (gatewayPaymentId: string, action: string) => {
      const body = JSON.stringify({
        events: [
          {
            id: `EV-${owner.tenantId}-${++n}`,
            resource_type: 'payments',
            action,
            links: { payment: gatewayPaymentId },
          },
        ],
      });
      await request(app.getHttpServer())
        .post(`/webhooks/gocardless/${owner.tenantId}`)
        .set('Content-Type', 'application/json')
        .set('Webhook-Signature', createHmac('sha256', SECRET).update(body).digest('hex'))
        .send(body)
        .expect(200);
    };
    const stuckNotices = () =>
      admin.notification.findMany({ where: { tenantId: owner.tenantId, type: 'payment.stuck' } });
    /** Justificante de fianza que se cobra junto a la factura. */
    const addDepositReceipt = async () => {
      const id = await createDraftInvoice(app, owner.accessToken, customerId, { unitPrice: 50 });
      await request(app.getHttpServer()).post(`/invoices/${id}/issue`).set(auth).expect(200);
      await admin.invoice.update({
        where: { id },
        data: { kind: 'deposit_receipt', bundledWithInvoiceId: invoiceId },
      });
      return id;
    };
    return {
      owner,
      addDepositReceipt,
      invoiceId,
      charge,
      invoice,
      payments,
      webhook,
      stuckNotices,
    };
  }

  /** El cobro sigue en GoCardless en el estado indicado. */
  function gatewaySays(status: string) {
    return jest
      .spyOn(client, 'getPayment')
      .mockImplementation(async (_t, _e, id) => ({ id, status, metadata: {} }));
  }

  describe('con identificador de la pasarela', () => {
    it('si se perdió el aviso, se consulta y se aplica una sola vez', async () => {
      const t = await setup('lost-webhook');
      await t.charge().expect(200);
      const gatewayPaymentId = (await t.payments())[0]!.gatewayPaymentId!;
      gatewaySays('confirmed');

      // Recién hecho no se consulta.
      await stale.reviewInProgress(new Date(Date.now() + DAY));
      expect((await t.payments())[0]!.status).toBe('processing');

      // A los días, a la vez que llega el aviso retrasado: se suma una vez.
      const later = new Date(Date.now() + 4 * DAY);
      await Promise.all([
        stale.reviewInProgress(later),
        stale.reviewInProgress(later),
        t.webhook(gatewayPaymentId, 'confirmed'),
      ]);
      expect((await t.payments()).map((p) => p.status)).toEqual(['succeeded']);
      expect(await t.invoice()).toMatchObject({ status: 'paid', amountPaid: 121 });
    });

    it('rechazado en la pasarela: queda fallido y se puede volver a cobrar', async () => {
      const t = await setup('rejected');
      await t.charge().expect(200);
      gatewaySays('cancelled');
      await stale.reviewInProgress(new Date(Date.now() + 4 * DAY));
      const [payment] = await t.payments();
      expect(payment).toMatchObject({ status: 'failed', failureReason: 'gocardless:cancelled' });
      await t.charge().expect(200);
    });

    it('sin resolver a los 10 días hábiles: sigue en curso y avisa una vez', async () => {
      const t = await setup('notice');
      await t.charge().expect(200);
      const query = jest.spyOn(client, 'getPayment').mockRejectedValue(new Error('sin red'));

      await stale.reviewInProgress(new Date(Date.now() + 8 * DAY));
      expect(await t.stuckNotices()).toHaveLength(0);

      const later = new Date(Date.now() + 20 * DAY);
      await Promise.all([stale.reviewInProgress(later), stale.reviewInProgress(later)]);
      await stale.reviewInProgress(later);
      expect(query).toHaveBeenCalled();
      expect((await t.payments())[0]!.status).toBe('processing');
      const notices = await t.stuckNotices();
      expect(notices).toHaveLength(1);
      expect(notices[0]!.link).toBe(`/invoices/${t.invoiceId}`);
    });
  });

  describe('GoCardless no responde al crear el cobro', () => {
    /** GoCardless crea el cobro pero la respuesta se pierde. */
    function loseResponse() {
      const original = client.createPayment.bind(client);
      const created: string[] = [];
      const spy = jest.spyOn(client, 'createPayment').mockImplementationOnce(async (...args) => {
        created.push((await original(...args)).id);
        throw new DOMException('The operation timed out', 'TimeoutError');
      });
      return { created, spy };
    }

    /** GoCardless da por cobrado lo que se le pregunte. */
    function nowCollected() {
      const original = client.getPayment.bind(client);
      jest.spyOn(client, 'getPayment').mockImplementation(async (...args) => {
        const found = await original(...args);
        return found && { ...found, status: 'confirmed' };
      });
    }

    const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

    it('queda en curso, no se puede volver a cobrar y el aviso lo aplica', async () => {
      const t = await setup('timeout-webhook');
      const { created, spy } = loseResponse();
      const res = await t.charge().expect(200);
      expect(res.body.status).toBe('processing');
      expect(spy.mock.calls[0]![2].idempotencyKey).toBe(`charge-${res.body.id as string}`);
      expect((await t.charge()).status).toBe(409);

      await t.webhook(created[0]!, 'confirmed');
      expect(await t.payments()).toMatchObject([
        { status: 'succeeded', gatewayPaymentId: created[0] },
      ]);
      expect(await t.invoice()).toMatchObject({ status: 'paid', amountPaid: 121 });
    });

    it('sin aviso, el repaso lo encuentra por el id de nuestro pago', async () => {
      const t = await setup('timeout-sweep');
      const { created } = loseResponse();
      await t.charge().expect(200);

      // Recién hecho no se consulta.
      await stale.run();
      expect((await t.payments())[0]!.gatewayPaymentId).toBeNull();

      await Promise.all([stale.run(later(20)), stale.run(later(20))]);
      expect(await t.payments()).toMatchObject([
        { status: 'processing', gatewayPaymentId: created[0] },
      ]);
      // Ya con identificador, lo confirma el aviso como cualquier otro.
      await t.webhook(created[0]!, 'confirmed');
      expect(await t.invoice()).toMatchObject({ status: 'paid', amountPaid: 121 });
    });

    it('si no se llegó a crear, solo se da por fallido tras una hora y comprobándolo', async () => {
      const t = await setup('timeout-never');
      jest.spyOn(client, 'createPayment').mockRejectedValueOnce(new TypeError('fetch failed'));
      await t.charge().expect(200);

      await stale.run(later(20));
      expect((await t.payments())[0]!.status).toBe('processing');

      // Sin poder consultar no se sabe nada: sigue en curso.
      const list = jest.spyOn(client, 'listPayments').mockRejectedValue(new Error('sin red'));
      await stale.run(later(90));
      expect((await t.payments())[0]!.status).toBe('processing');

      // Tampoco si el mandato no está en esa cuenta (otro entorno u otra clave).
      list.mockRestore();
      const mandate = jest.spyOn(client, 'getMandate').mockRejectedValue(new Error('HTTP 404'));
      await stale.run(later(90));
      expect((await t.payments())[0]!.status).toBe('processing');

      mandate.mockRestore();
      await stale.run(later(90));
      expect(await t.payments()).toMatchObject([
        { status: 'failed', failureReason: 'gocardless_no_charge' },
      ]);
      await t.charge().expect(200);
    });

    it('si aparece un cobro que se dio por no hecho, el aviso lo recupera', async () => {
      const t = await setup('timeout-late');
      const { created } = loseResponse();
      await t.charge().expect(200);
      jest.spyOn(client, 'listPayments').mockResolvedValue([]);
      await stale.run(later(90));
      expect((await t.payments())[0]!.status).toBe('failed');

      nowCollected();
      await t.webhook(created[0]!, 'confirmed');
      expect(await t.payments()).toMatchObject([
        { status: 'succeeded', gatewayPaymentId: created[0] },
      ]);
      expect(await t.invoice()).toMatchObject({ status: 'paid', amountPaid: 121 });
    });

    it('la fianza cobrada en el mismo cargo sigue la suerte de la factura', async () => {
      const t = await setup('timeout-deposit');
      const receiptId = await t.addDepositReceipt();
      const { created } = loseResponse();
      await t.charge().expect(200);
      await stale.run(later(20));
      const rows = await admin.payment.findMany({
        where: { invoiceId: { in: [t.invoiceId, receiptId] } },
      });
      expect(rows.map((p) => p.gatewayPaymentId)).toEqual([created[0], created[0]]);
      await t.webhook(created[0]!, 'confirmed');
      const invoices = await admin.invoice.findMany({
        where: { id: { in: [t.invoiceId, receiptId] } },
        select: { status: true },
      });
      expect(invoices).toEqual([{ status: 'paid' }, { status: 'paid' }]);
    });

    it('si no se creó, la factura y la fianza quedan fallidas a la vez', async () => {
      const t = await setup('timeout-deposit-never');
      const receiptId = await t.addDepositReceipt();
      jest.spyOn(client, 'createPayment').mockRejectedValueOnce(new TypeError('fetch failed'));
      await t.charge().expect(200);
      await stale.run(later(90));
      const rows = await admin.payment.findMany({
        where: { invoiceId: { in: [t.invoiceId, receiptId] } },
      });
      expect(rows.map((p) => p.status)).toEqual(['failed', 'failed']);
    });

    it('si aparece después de haber vuelto a cobrar, se registra y avisa de lo que sobra', async () => {
      const t = await setup('timeout-duplicated');
      const { created } = loseResponse();
      await t.charge().expect(200);
      jest.spyOn(client, 'listPayments').mockResolvedValue([]);
      await stale.run(later(90));
      await t.charge().expect(200);
      const second = (await t.payments())[1]!.gatewayPaymentId!;
      const notices = () =>
        admin.notification.findMany({
          where: { tenantId: t.owner.tenantId, type: 'payment.overpaid' },
          orderBy: { createdAt: 'asc' },
        });

      nowCollected();
      await t.webhook(created[0]!, 'confirmed');
      await t.webhook(created[0]!, 'paid_out');
      expect((await t.payments()).map((p) => p.status)).toEqual(['succeeded', 'processing']);
      expect(await t.invoice()).toMatchObject({ status: 'paid', amountPaid: 121 });
      expect((await notices()).map((x) => x.title)).toEqual(['Posible cobro duplicado']);
      expect((await notices())[0]!.body).toContain(created[0]);

      // El otro también se cobra: queda registrado y sobra entero.
      await t.webhook(second, 'confirmed');
      expect((await t.payments()).map((p) => p.status)).toEqual(['succeeded', 'succeeded']);
      expect((await t.invoice()).amountPaid).toBe(242);
      expect(await notices()).toHaveLength(2);
      expect((await notices())[1]!.body).toContain('121.00 €');
    });

    it('un rechazo de GoCardless sí es un cobro fallido', async () => {
      const t = await setup('rejected-4xx');
      jest
        .spyOn(client, 'request')
        .mockResolvedValue({ status: 422, data: { error: { message: 'Mandate cancelled' } } });
      jest.spyOn(client as unknown as { stub: boolean }, 'stub', 'get').mockReturnValue(false);
      const res = await t.charge().expect(200);
      expect(res.body.status).toBe('failed');
    });
  });
});
