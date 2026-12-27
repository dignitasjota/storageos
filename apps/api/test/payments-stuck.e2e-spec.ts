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
    return { owner, invoiceId, charge, invoice, payments, webhook, stuckNotices };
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
});
