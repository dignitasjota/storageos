import { createHmac } from 'node:crypto';

import request from 'supertest';

import { GoCardlessClient } from '../src/modules/payments/gocardless/gocardless-client';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Ids de evento únicos por ejecución. */
const RUN = Date.now().toString(36);

describe('GoCardless settings + webhook (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('config cifrada (no devuelve secretos) + webhook firmado', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const webhookSecret = 'whsec_test_gocardless_123456';

    // Por defecto vacío.
    const before = await request(app.getHttpServer()).get('/settings/gocardless').set(auth);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      enabled: false,
      hasAccessToken: false,
      hasWebhookSecret: false,
    });

    // Guardar credenciales + activar.
    const save = await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_abcdef123456',
      webhookSecret,
      environment: 'sandbox',
      enabled: true,
    });
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({
      environment: 'sandbox',
      enabled: true,
      hasAccessToken: true,
      hasWebhookSecret: true,
    });
    // Nunca devuelve el token ni el secret en claro.
    expect(JSON.stringify(save.body)).not.toContain('sandbox_token');
    expect(JSON.stringify(save.body)).not.toContain(webhookSecret);

    // Webhook con firma VÁLIDA → 200.
    const body = JSON.stringify({ events: [{ id: 'EV1', action: 'created' }] });
    const sig = createHmac('sha256', webhookSecret).update(body).digest('hex');
    const ok = await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', sig)
      .send(body);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ received: true });

    // Webhook con firma INVÁLIDA → 400.
    const bad = await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', 'deadbeef')
      .send(body);
    expect(bad.status).toBe(400);
  });

  it('no deja activar sin credenciales', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-noc');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const res = await request(app.getHttpServer())
      .put('/settings/gocardless')
      .set(auth)
      .send({ environment: 'sandbox', enabled: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('gocardless_credentials_required');
  });

  it('mandato (staff): start → complete → método de pago SEPA registrado', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-mandate');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken, { email: 'gc-m@e2e.local' });

    // start sin GoCardless activado → 400.
    const notEnabled = await request(app.getHttpServer())
      .post('/settings/gocardless/mandate/start')
      .set(auth)
      .send({ customerId });
    expect(notEnabled.status).toBe(400);
    expect(notEnabled.body.code).toBe('gocardless_not_enabled');

    // Activar GoCardless.
    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_mandate_123456',
      webhookSecret: 'whsec_mandate_123456',
      environment: 'sandbox',
      enabled: true,
    });

    // start → URL de autorización (stub) + billingRequestId.
    const start = await request(app.getHttpServer())
      .post('/settings/gocardless/mandate/start')
      .set(auth)
      .send({ customerId });
    expect(start.status).toBe(200);
    expect(start.body.authorisationUrl).toContain('gocardless.com');
    expect(typeof start.body.billingRequestId).toBe('string');

    // complete → registra el PaymentMethod SEPA (gateway gocardless).
    const complete = await request(app.getHttpServer())
      .post('/settings/gocardless/mandate/complete')
      .set(auth)
      .send({ customerId, billingRequestId: start.body.billingRequestId });
    expect(complete.status).toBe(200);
    expect(complete.body).toMatchObject({
      customerId,
      gateway: 'gocardless',
      type: 'sepa_debit',
      isDefault: true,
      last4: '0001',
    });
    expect(complete.body.mandateReference).toBeTruthy();

    // Aparece en los métodos de pago del cliente.
    const pms = await request(app.getHttpServer())
      .get(`/customers/${customerId}/payment-methods`)
      .set(auth);
    expect(pms.body.some((pm: { gateway: string }) => pm.gateway === 'gocardless')).toBe(true);
  });

  it(
    'un billingRequestId iniciado para el cliente A no se puede completar sobre el cliente B ' +
      '(IDOR: el identificador viaja por sessionStorage del frontend, no está protegido de otro modo)',
    async () => {
      const owner = await registerVerifiedUser(app, 'gocardless-idor');
      const auth = { Authorization: `Bearer ${owner.accessToken}` };
      const customerA = await createCustomer(app, owner.accessToken, {
        email: 'gc-idor-a@e2e.local',
      });
      const customerB = await createCustomer(app, owner.accessToken, {
        email: 'gc-idor-b@e2e.local',
      });

      await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
        accessToken: 'sandbox_token_idor_123456',
        webhookSecret: 'whsec_idor_123456',
        environment: 'sandbox',
        enabled: true,
      });

      // A inicia su propio flujo.
      const start = await request(app.getHttpServer())
        .post('/settings/gocardless/mandate/start')
        .set(auth)
        .send({ customerId: customerA });
      expect(start.status).toBe(200);
      const billingRequestId = start.body.billingRequestId as string;

      // Intentar completarlo "para B" (mismo billingRequestId, otro customerId) → 404.
      const crossComplete = await request(app.getHttpServer())
        .post('/settings/gocardless/mandate/complete')
        .set(auth)
        .send({ customerId: customerB, billingRequestId });
      expect(crossComplete.status).toBe(404);
      expect(crossComplete.body.code).toBe('billing_request_not_found');

      // B no tiene ningún método de pago registrado.
      const pmsB = await request(app.getHttpServer())
        .get(`/customers/${customerB}/payment-methods`)
        .set(auth);
      expect(pmsB.body).toHaveLength(0);

      // El propio A sí puede completarlo con normalidad.
      const ownComplete = await request(app.getHttpServer())
        .post('/settings/gocardless/mandate/complete')
        .set(auth)
        .send({ customerId: customerA, billingRequestId });
      expect(ownComplete.status).toBe(200);
      expect(ownComplete.body.customerId).toBe(customerA);
    },
  );

  it('mandato (área de clientes): GoCardless vuelve a la web del negocio en la que está el inquilino', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-portal-return');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken, {
      email: 'gc-portal-return@e2e.local',
    });
    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_portal_123456',
      webhookSecret: 'whsec_portal_123456',
      environment: 'sandbox',
      enabled: true,
    });
    const link = await request(app.getHttpServer())
      .post(`/customers/${customerId}/portal-link`)
      .set(auth);
    const platform = new URL(link.body.url);
    const consume = await request(app.getHttpServer())
      .post('/portal/login/consume')
      .send({ token: platform.searchParams.get('token') });
    const portal = { Authorization: `Bearer ${consume.body.accessToken}` };

    const flow = jest.spyOn(app.get(GoCardlessClient), 'createBillingRequestFlow');
    const redirectFor = async (body: Record<string, unknown>) => {
      flow.mockClear();
      const res = await request(app.getHttpServer())
        .post('/portal/me/gocardless/mandate/start')
        .set(portal)
        .send(body);
      expect(res.status).toBe(200);
      return flow.mock.calls[0]![2] as { redirectUri: string; exitUri: string };
    };

    // Su subdominio: vuelve ahí, a la página que completa el mandato.
    const subdomain = `${platform.protocol}//${owner.slug}.${platform.host}`;
    const sub = await redirectFor({ returnOrigin: subdomain });
    expect(sub.redirectUri).toBe(`${subdomain}/portal/gocardless/complete`);
    expect(sub.exitUri).toBe(`${subdomain}/portal/gocardless/complete?cancelled=1`);
    // Un origen ajeno no vale; sin origen, la plataforma.
    expect((await redirectFor({ returnOrigin: 'https://evil.example' })).redirectUri).toBe(
      `${platform.origin}/portal/gocardless/complete`,
    );
    expect((await redirectFor({})).redirectUri).toBe(
      `${platform.origin}/portal/gocardless/complete`,
    );
    flow.mockRestore();
  });

  it('cobro: charge → payment processing → webhook confirmed marca la factura pagada', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-charge');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const webhookSecret = 'whsec_charge_123456';
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, { email: 'gc-c@e2e.local' });

    // Activar GoCardless + crear el mandato (PM SEPA default).
    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_charge_123456',
      webhookSecret,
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
      .send({ customerId, billingRequestId: start.body.billingRequestId });

    // Factura emitida.
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 50,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);

    // Cobro por GoCardless → queda `processing` (espera al webhook).
    const charge = await request(app.getHttpServer())
      .post(`/payments/invoices/${invoiceId}/charge`)
      .set(auth)
      .send({});
    expect(charge.status).toBe(200);
    expect(charge.body).toMatchObject({ gateway: 'gocardless', status: 'processing' });
    const gatewayPaymentId = charge.body.gatewayPaymentId as string;
    expect(gatewayPaymentId).toContain('PM-stub-');

    // La factura aún no está pagada.
    const before = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(before.body.status).not.toBe('paid');

    // Webhook payments.confirmed → marca la factura pagada.
    const body = JSON.stringify({
      events: [
        {
          id: `EV-pay-${RUN}`,
          resource_type: 'payments',
          action: 'confirmed',
          links: { payment: gatewayPaymentId },
        },
      ],
    });
    const sig = createHmac('sha256', webhookSecret).update(body).digest('hex');
    const hook = await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', sig)
      .send(body);
    expect(hook.status).toBe(200);

    const after = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(after.body.status).toBe('paid');
    const paidOnce = after.body.amountPaid as number;

    // El cobro por pasarela también emite `invoice_paid` (antes solo el manual):
    // lo prueba la notificación in-app «Pago recibido» al staff.
    let paidNotif = false;
    for (let i = 0; i < 15 && !paidNotif; i++) {
      const notifs = await request(app.getHttpServer()).get('/notifications').set(auth);
      paidNotif = (notifs.body.items as { type: string; link: string | null }[]).some(
        (n) => n.type === 'invoice.paid' && n.link === `/invoices/${invoiceId}`,
      );
      if (!paidNotif) await new Promise((r) => setTimeout(r, 300));
    }
    expect(paidNotif).toBe(true);

    // Dedup: reenviar el MISMO evento `EV-pay` (GoCardless reentrega lotes) NO
    // debe volver a sumar al amountPaid.
    const dup = await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', sig)
      .send(body);
    expect(dup.status).toBe(200);
    const afterDup = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(afterDup.body.amountPaid).toBe(paidOnce);

    // Devolución (charged_back): revierte el cobro → la factura deja de estar pagada.
    const cbBody = JSON.stringify({
      events: [
        {
          id: `EV-cb-${RUN}`,
          resource_type: 'payments',
          action: 'charged_back',
          links: { payment: gatewayPaymentId },
        },
      ],
    });
    const cbSig = createHmac('sha256', webhookSecret).update(cbBody).digest('hex');
    await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', cbSig)
      .send(cbBody)
      .expect(200);

    const reverted = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(reverted.body.status).not.toBe('paid');
    expect(Number(reverted.body.amountPaid)).toBe(0);
  });

  it('reembolso: una factura cobrada por GoCardless se reembolsa por su API', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-refund');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const webhookSecret = 'whsec_refund_123456';
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, { email: 'gc-r@e2e.local' });

    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_refund_123456',
      webhookSecret,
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
      .send({ customerId, billingRequestId: start.body.billingRequestId });

    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);

    // Cobro + confirmación por webhook → factura pagada (100 €).
    const charge = await request(app.getHttpServer())
      .post(`/payments/invoices/${invoiceId}/charge`)
      .set(auth)
      .send({});
    const gatewayPaymentId = charge.body.gatewayPaymentId as string;
    const okBody = JSON.stringify({
      events: [
        {
          id: `EV-refund-pay-${owner.tenantId}`,
          resource_type: 'payments',
          action: 'confirmed',
          links: { payment: gatewayPaymentId },
        },
      ],
    });
    await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', createHmac('sha256', webhookSecret).update(okBody).digest('hex'))
      .send(okBody)
      .expect(200);
    const paid = await request(app.getHttpServer()).get(`/invoices/${invoiceId}`).set(auth);
    expect(paid.body.status).toBe('paid');

    // La factura de 100 € lleva IVA 21% → total 121 €.
    expect(Number(paid.body.total)).toBe(121);

    // Reembolso parcial (40 €) → se procesa por la API de GoCardless (stub),
    // la factura queda `partially_refunded` (antes daba 400 refund_not_supported_gateway).
    const refund = await request(app.getHttpServer())
      .post(`/invoices/${invoiceId}/refund`)
      .set(auth)
      .send({ amount: 40, reason: 'baja anticipada' });
    expect(refund.status).toBe(200);
    expect(refund.body.status).toBe('partially_refunded');
    expect(Number(refund.body.amountRefunded)).toBe(40);

    // El resto (81 €) se pide y GoCardless no contesta: no se sabe si se hizo.
    const client = app.get(GoCardlessClient);
    const create = jest.spyOn(client, 'createRefund').mockRejectedValueOnce(new Error('cortado'));
    const send = (body: object) =>
      request(app.getHttpServer()).post(`/invoices/${invoiceId}/refund`).set(auth).send(body);
    const lost = await send({ amount: 81 });
    expect(lost.status).toBe(409);
    expect(lost.body.code).toBe('refund_unconfirmed');
    const key = create.mock.calls[0]![2].idempotencyKey;
    const options = await request(app.getHttpServer())
      .get(`/invoices/${invoiceId}/refund-options`)
      .set(auth);
    expect(options.body.unconfirmed).toMatchObject({ amount: 81 });
    // Por otro importe o como saldo a favor podría devolverse dos veces.
    for (const other of [{ amount: 10 }, { amount: 81, method: 'credit' }]) {
      const res = await send(other);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('refund_unconfirmed_pending');
    }
    expect(create).toHaveBeenCalledTimes(1);

    // Repetida por el mismo importe: se busca, estaba hecha y no se pide otra.
    // Total 121, factura totalmente reembolsada.
    const list = jest
      .spyOn(client, 'listRefunds')
      .mockResolvedValueOnce([{ id: 'RF-1', status: 'submitted', metadata: { refundKey: key } }]);
    const rest = await request(app.getHttpServer())
      .post(`/invoices/${invoiceId}/refund`)
      .set(auth)
      .send({ amount: 81 });
    expect(rest.status).toBe(200);
    expect(rest.body.status).toBe('refunded');
    expect(Number(rest.body.amountRefunded)).toBe(121);
    expect(create).toHaveBeenCalledTimes(1);
    create.mockRestore();
    list.mockRestore();
  });

  it('adeudo rechazado (webhook failed) → aviso de cobro rechazado al inquilino', async () => {
    const owner = await registerVerifiedUser(app, 'gocardless-fail');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const webhookSecret = 'whsec_fail_123456';
    await ensureDefaultSeries(app, owner.accessToken);
    const email = `gc-fail-${Date.now()}@e2e.local`;
    const customerId = await createCustomer(app, owner.accessToken, { email });
    await request(app.getHttpServer()).put('/settings/gocardless').set(auth).send({
      accessToken: 'sandbox_token_fail_123456',
      webhookSecret,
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
      .send({ customerId, billingRequestId: start.body.billingRequestId });
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 50,
    });
    await request(app.getHttpServer()).post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);
    const charge = await request(app.getHttpServer())
      .post(`/payments/invoices/${invoiceId}/charge`)
      .set(auth)
      .send({});
    const gatewayPaymentId = charge.body.gatewayPaymentId as string;

    const body = JSON.stringify({
      events: [
        {
          id: `EV-fail-${owner.tenantId}`,
          resource_type: 'payments',
          action: 'failed',
          links: { payment: gatewayPaymentId },
          details: { cause: 'insufficient_funds' },
        },
      ],
    });
    const sig = createHmac('sha256', webhookSecret).update(body).digest('hex');
    await request(app.getHttpServer())
      .post(`/webhooks/gocardless/${owner.tenantId}`)
      .set('Content-Type', 'application/json')
      .set('Webhook-Signature', sig)
      .send(body)
      .expect(200);

    const mail = await waitForEmail(email, { subjectIncludes: 'No hemos podido cobrar' });
    expect(mail.Text).toMatch(/60,50\s€/);
  }, 90_000);
});
