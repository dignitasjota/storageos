import StripeSDK from 'stripe';
import request from 'supertest';

import { InvoicePdfJobsService } from '../../src/modules/billing/invoice-pdf-jobs.service';
import { PrismaAdminService } from '../../src/modules/database/prisma-admin.service';
import { JOB_BILLING_INVOICE_PDF } from '../../src/modules/queues/queues.module';
import { registerVerifiedUser } from '../helpers/auth-flow';
import { createDraftInvoice } from '../helpers/billing-fixtures';
import { createCustomer } from '../helpers/customer-fixtures';
import { cleanupTestTenants } from '../helpers/tenant-fixtures';
import { createTestApp } from '../helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

/**
 * Modo recuperación del worker (RECOVERY_WORKER_MODE=true) con RECOVERY_READ_ONLY=false:
 * los callbacks de pasarela se cortan antes de cualquier efecto, los cobros y
 * sesiones de pago nuevos no crean nada, y el registro manual de pagos sigue
 * funcionando. En modo normal, el mismo callback sí se procesa (regresión).
 *
 * El modo se cambia por petición: la guarda lee el entorno en cada llamada.
 */
describe('Modo recuperación: webhooks, cobros y pago manual (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let token: string;
  let customerId: string;

  const saved = {
    RECOVERY_WORKER_MODE: process.env.RECOVERY_WORKER_MODE,
    RECOVERY_READ_ONLY: process.env.RECOVERY_READ_ONLY,
    INVOICE_PDF_IN_TESTS: process.env.INVOICE_PDF_IN_TESTS,
  };
  const stripe = new StripeSDK('sk_test_dummy');
  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  function recovery(): void {
    process.env.RECOVERY_WORKER_MODE = 'true';
    process.env.RECOVERY_READ_ONLY = 'false';
  }
  function normal(): void {
    process.env.RECOVERY_WORKER_MODE = 'false';
    process.env.RECOVERY_READ_ONLY = 'false';
  }
  function signedStripeEvent(eventId: string) {
    const payload = JSON.stringify({
      id: eventId,
      object: 'event',
      type: 'customer.updated',
      data: { object: { id: 'cus_recovery_unknown', object: 'customer' } },
    });
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_dummy',
    });
    return { payload, header };
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    const owner = await registerVerifiedUser(app, 'recovery');
    token = owner.accessToken;
    customerId = await createCustomer(app, token);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  describe('callbacks de pasarela', () => {
    const paths: Array<[string, () => request.Test]> = [
      [
        '/webhooks/stripe',
        () => http().post('/webhooks/stripe').set('content-type', 'application/json').send('{}'),
      ],
      [
        '/webhooks/stripe-connect',
        () =>
          http()
            .post('/webhooks/stripe-connect')
            .set('content-type', 'application/json')
            .send('{}'),
      ],
      [
        `/webhooks/gocardless/${'0b5e3f7a-1111-4222-8333-444455556666'}`,
        () =>
          http()
            .post('/webhooks/gocardless/0b5e3f7a-1111-4222-8333-444455556666')
            .set('content-type', 'application/json')
            .send('{"events":[]}'),
      ],
      [
        '/webhooks/redsys',
        () =>
          http()
            .post('/webhooks/redsys')
            .set('content-type', 'application/x-www-form-urlencoded')
            .send('Ds_SignatureVersion=HMAC_SHA256_V1&Ds_MerchantParameters=x&Ds_Signature=y'),
      ],
      [
        '/webhooks/redsys/platform',
        () =>
          http()
            .post('/webhooks/redsys/platform')
            .set('content-type', 'application/x-www-form-urlencoded')
            .send('Ds_SignatureVersion=HMAC_SHA256_V1&Ds_MerchantParameters=x&Ds_Signature=y'),
      ],
    ];

    it.each(paths)('%s responde 503 con Retry-After y no procesa nada', async (_path, send) => {
      recovery();
      const res = await send().expect(503);
      expect(res.headers['retry-after']).toBe('3600');
      expect(res.body).toMatchObject({ statusCode: 503, code: 'recovery_webhooks_blocked' });
    });

    it('con firma de Stripe válida no hay ningún efecto: el evento no se marca como procesado', async () => {
      recovery();
      const eventId = `evt_recovery_${Date.now()}`;
      const { payload, header } = signedStripeEvent(eventId);
      const res = await http()
        .post('/webhooks/stripe')
        .set('stripe-signature', header)
        .set('content-type', 'application/json')
        .send(payload)
        .expect(503);
      expect(res.body.code).toBe('recovery_webhooks_blocked');
      expect(await admin.processedStripeEvent.findUnique({ where: { id: eventId } })).toBeNull();
    });

    it('en modo normal el mismo callback firmado sí se procesa (regresión)', async () => {
      normal();
      const eventId = `evt_normal_${Date.now()}`;
      const { payload, header } = signedStripeEvent(eventId);
      const res = await http()
        .post('/webhooks/stripe')
        .set('stripe-signature', header)
        .set('content-type', 'application/json')
        .send(payload);
      expect(res.status).not.toBe(503);
      expect(res.body?.code).not.toBe('recovery_webhooks_blocked');
      expect(
        await admin.processedStripeEvent.findUnique({ where: { id: eventId } }),
      ).not.toBeNull();
    });
  });

  describe('cobros y sesiones de pago nuevas', () => {
    it('cobrar una factura responde 503 y no crea ningún pago', async () => {
      normal();
      const invoiceId = await createDraftInvoice(app, token, customerId, { unitPrice: 50 });
      await http().post(`/invoices/${invoiceId}/issue`).set(auth()).expect(200);
      const before = await admin.payment.count({ where: { invoiceId } });

      recovery();
      const res = await http()
        .post(`/payments/invoices/${invoiceId}/charge`)
        .set(auth())
        .send({})
        .expect(503);
      expect(res.body.code).toBe('recovery_blocked');
      expect(await admin.payment.count({ where: { invoiceId } })).toBe(before);
    });

    it('el alta de un método de pago (SetupIntent) responde 503', async () => {
      recovery();
      const res = await http()
        .post('/payment-methods/setup-intent')
        .set(auth())
        .send({ customerId })
        .expect(503);
      expect(res.body.code).toBe('recovery_blocked');
    });
  });

  describe('registro manual de pagos', () => {
    it('marcar pagada en recuperación funciona y encola el PDF', async () => {
      normal();
      const invoiceId = await createDraftInvoice(app, token, customerId, { unitPrice: 40 });
      await http().post(`/invoices/${invoiceId}/issue`).set(auth()).expect(200);

      recovery();
      process.env.INVOICE_PDF_IN_TESTS = 'true';
      // La cola que usa el servicio de PDF (no otra instancia del mismo nombre).
      const queue = (app.get(InvoicePdfJobsService) as unknown as { queue: Queue }).queue;
      const add = jest.spyOn(queue, 'add').mockResolvedValue({} as never);
      try {
        const res = await http()
          .post(`/invoices/${invoiceId}/mark-paid`)
          .set(auth())
          .send({ amount: 48.4, methodType: 'cash' })
          .expect(200);
        expect(res.body.status).toBe('paid');

        // El PDF se encola en segundo plano tras el evento de pago.
        const deadline = Date.now() + 5000;
        while (
          !add.mock.calls.some(([name]) => name === JOB_BILLING_INVOICE_PDF) &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(add.mock.calls.map(([name]) => name)).toContain(JOB_BILLING_INVOICE_PDF);
      } finally {
        add.mockRestore();
      }
    });
  });
});
