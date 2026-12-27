import { createHmac } from 'node:crypto';

import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const RUN = Date.now().toString(36);

describe('Eventos de GoCardless separados por negocio (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** Negocio con GoCardless activo y una factura con su adeudo en curso. */
  async function chargedInvoice(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const secret = `whsec_${suffix}_123456`;
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${suffix}-${RUN}@e2e.local`,
    });
    await request(app.getHttpServer())
      .put('/settings/gocardless')
      .set(auth)
      .send({
        accessToken: `sandbox_token_${suffix}_123456`,
        webhookSecret: secret,
        environment: 'sandbox',
        enabled: true,
      })
      .expect(200);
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
      unitPrice: 50,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);
    const charge = await request(app.getHttpServer())
      .post(`/payments/invoices/${invoiceId}/charge`)
      .set(auth)
      .send({});
    const paymentId = charge.body.gatewayPaymentId as string;
    const invoiceStatus = async () =>
      (await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth)).body
        .status as string;
    return { tenantId: owner.tenantId, secret, paymentId, invoiceStatus };
  }

  async function confirm(
    tenant: { tenantId: string; secret: string },
    eventId: string,
    paymentId: string,
  ) {
    const body = JSON.stringify({
      events: [
        {
          id: eventId,
          resource_type: 'payments',
          action: 'confirmed',
          links: { payment: paymentId },
        },
      ],
    });
    await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${tenant.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', createHmac('sha256', tenant.secret).update(body).digest('hex'))
      .send(body)
      .expect(200);
  }

  it('el id anotado por un negocio no descarta el aviso de otro', async () => {
    const mine = await chargedInvoice('gc-events-a');
    const other = await chargedInvoice('gc-events-b');
    const eventId = `EV-shared-${RUN}`;

    // El otro negocio recibe primero el mismo id: con un cobro suyo y con uno ajeno.
    await confirm(other, eventId, other.paymentId);
    await confirm(other, `${eventId}-2`, mine.paymentId);
    expect(await other.invoiceStatus()).toBe('paid');
    expect(await mine.invoiceStatus()).not.toBe('paid');

    await confirm(mine, eventId, mine.paymentId);
    expect(await mine.invoiceStatus()).toBe('paid');
  }, 90_000);
});
