import { createHmac } from 'node:crypto';

import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { GoCardlessClient } from '../src/modules/payments/gocardless/gocardless-client';
import { PaymentsService } from '../src/modules/payments/payments.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const SECRET = 'whsec_order_123456';

/**
 * Los avisos de la pasarela pueden llegar tarde o desordenados: un «cobrado»
 * atrasado no vuelve a dar por cobrado lo que el banco devolvió.
 */
describe('Avisos de cobro atrasados tras una devolución (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let client: GoCardlessClient;
  let owner: { accessToken: string; tenantId: string };
  let customerId: string;
  let n = 0;
  const auth = () => ({ Authorization: `Bearer ${owner.accessToken}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    client = app.get(GoCardlessClient);
    owner = await registerVerifiedUser(app, 'retorder');
    await ensureDefaultSeries(app, owner.accessToken);
    customerId = await createCustomer(app, owner.accessToken);
    await request(app.getHttpServer())
      .put('/settings/gocardless')
      .set(auth())
      .send({
        accessToken: 'sandbox_token_order_123456',
        webhookSecret: SECRET,
        environment: 'sandbox',
        enabled: true,
      })
      .expect(200);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** Factura de 121 € con un adeudo en curso. */
  async function setup(gateway: 'gocardless' | 'stripe' = 'gocardless') {
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth()).expect(200);
    const gatewayPaymentId = `${gateway === 'stripe' ? 'pi' : 'PM'}_order_${Date.now()}_${++n}`;
    const { id: paymentId } = await admin.payment.create({
      data: {
        tenantId: owner.tenantId,
        invoiceId,
        customerId,
        amount: 121,
        status: 'processing',
        methodType: 'sepa_debit',
        gateway,
        gatewayPaymentId,
      },
    });
    const send = (action: string, id = `EV-order-${owner.tenantId}-${++n}`) => {
      const body = JSON.stringify({
        events: [{ id, resource_type: 'payments', action, links: { payment: gatewayPaymentId } }],
      });
      return request(app.getHttpServer())
        .post(`/webhooks/gocardless/${owner.tenantId}`)
        .set('Content-Type', 'application/json')
        .set('Webhook-Signature', createHmac('sha256', SECRET).update(body).digest('hex'))
        .send(body);
    };
    const state = async () => {
      const [p, i] = await Promise.all([
        admin.payment.findUniqueOrThrow({ where: { id: paymentId } }),
        admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } }),
      ]);
      return {
        payment: p.status,
        returned: p.returnedAt !== null,
        invoice: i.status,
        paid: Number(i.amountPaid),
      };
    };
    const notices = () =>
      admin.notification.findMany({
        where: {
          tenantId: owner.tenantId,
          type: 'payment.overpaid',
          link: `/invoices/${invoiceId}`,
        },
      });
    return { invoiceId, gatewayPaymentId, send, state, notices };
  }

  function gatewaySays(status: string) {
    return jest
      .spyOn(client, 'getPayment')
      .mockImplementation(async (_t, _e, id) => ({ id, status, metadata: {} }));
  }

  const RETURNED = { payment: 'failed', returned: true, invoice: 'issued', paid: 0 };

  it('cobrado → devuelto → «paid_out» atrasado: la factura sigue pendiente', async () => {
    const t = await setup();
    await t.send('confirmed').expect(200);
    expect(await t.state()).toMatchObject({ invoice: 'paid', paid: 121 });
    await t.send('charged_back').expect(200);
    gatewaySays('charged_back');
    await t.send('paid_out').expect(200);
    expect(await t.state()).toEqual(RETURNED);
    expect(await t.notices()).toHaveLength(0);
  });

  it('la devolución llega antes que el «cobrado»: tampoco se da por pagada', async () => {
    const t = await setup();
    gatewaySays('charged_back');
    await t.send('charged_back').expect(200);
    await t.send('confirmed').expect(200);
    expect(await t.state()).toEqual(RETURNED);
  });

  it('el fallo tardío llega antes que el «cobrado»', async () => {
    const t = await setup();
    gatewaySays('failed');
    await t.send('failed').expect(200);
    await t.send('confirmed').expect(200);
    expect(await t.state()).toMatchObject({ payment: 'failed', invoice: 'issued', paid: 0 });
  });

  it('devolución y «cobrado» a la vez, en cualquier orden: siempre queda pendiente', async () => {
    for (let i = 0; i < 4; i += 1) {
      const t = await setup();
      gatewaySays('charged_back');
      const rs = await Promise.all([t.send('charged_back'), t.send('confirmed')]);
      expect(rs.map((r) => r.status)).toEqual([200, 200]);
      expect(await t.state()).toEqual(RETURNED);
    }
  });

  it('fallido que GoCardless acabó cobrando (reintento): se aplica', async () => {
    const t = await setup();
    await t.send('failed').expect(200);
    gatewaySays('confirmed');
    await Promise.all([t.send('confirmed').expect(200), t.send('paid_out').expect(200)]);
    expect(await t.state()).toMatchObject({ payment: 'succeeded', invoice: 'paid', paid: 121 });
  });

  it('sin poder preguntar no se decide nada: GoCardless reenvía el aviso y entonces se aplica', async () => {
    const t = await setup();
    await t.send('failed').expect(200);
    const spy = jest.spyOn(client, 'getPayment').mockRejectedValue(new Error('sin red'));
    const id = `EV-order-retry-${Date.now()}`;
    expect((await t.send('confirmed', id)).status).toBeGreaterThanOrEqual(500);
    expect(await t.state()).toMatchObject({ payment: 'failed', paid: 0 });
    spy.mockRestore();
    gatewaySays('confirmed');
    await t.send('confirmed', id).expect(200);
    expect(await t.state()).toMatchObject({ payment: 'succeeded', invoice: 'paid', paid: 121 });
  });

  it('devuelto aquí pero cobrado en GoCardless: no se toca y avisa una vez', async () => {
    const t = await setup();
    await t.send('confirmed').expect(200);
    await t.send('charged_back').expect(200);
    gatewaySays('paid_out');
    await t.send('confirmed').expect(200);
    await t.send('paid_out').expect(200);
    expect(await t.state()).toEqual(RETURNED);
    const notices = await t.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain(t.gatewayPaymentId);
  });

  it('Stripe: una disputa que llega antes que el «cobrado», y ganarla', async () => {
    const t = await setup('stripe');
    const payments = app.get(PaymentsService);
    const base = { tenantId: owner.tenantId, gatewayPaymentId: t.gatewayPaymentId };
    const collected = () =>
      payments.syncFromWebhook({ ...base, newStatus: 'succeeded', paidAt: new Date() });
    await payments.syncDisputeFromWebhook({ ...base, reason: 'debit_not_authorized' });
    await collected();
    expect(await t.state()).toEqual(RETURNED);
    // Ganada: el cobro cuenta (una sola vez).
    await payments.syncDisputeClosedFromWebhook({ ...base, status: 'won' });
    for (let i = 0; i < 40 && (await t.state()).paid === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await collected();
    expect(await t.state()).toEqual({
      payment: 'succeeded',
      returned: false,
      invoice: 'paid',
      paid: 121,
    });
  });
});
