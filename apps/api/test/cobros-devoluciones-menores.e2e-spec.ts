import { createHmac } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import StripeSDK from 'stripe';
import request from 'supertest';

import { CryptoService } from '../src/common/crypto/crypto.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { SignaturesService } from '../src/modules/move-in/signatures.service';
import { PAYMENT_GATEWAY, PaymentGateway } from '../src/modules/payments/payment-gateway.interface';
import { PaymentsService } from '../src/modules/payments/payments.service';
import {
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';
import { ProductStockService } from '../src/modules/products/product-stock.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Casos de cobro y devolución: exceso, devoluciones que fallan y dinero a medias. */
describe('Cobros y devoluciones: casos menores (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let gateway: PaymentGateway;
  let payments: PaymentsService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    gateway = app.get<PaymentGateway>(PAYMENT_GATEWAY);
    payments = app.get(PaymentsService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function tenant(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    return { owner, auth };
  }
  type Tenant = Awaited<ReturnType<typeof tenant>>;

  /** Factura de 121 € con un cargo de tarjeta aún sin respuesta. */
  async function chargingInvoice(t: Tenant) {
    const { owner, auth } = t;
    const customerId = await createCustomer(app, owner.accessToken);
    await admin.paymentMethod.create({
      data: {
        tenantId: owner.tenantId,
        customerId,
        type: 'card',
        gateway: 'stripe',
        gatewayCustomerId: 'cus_x',
        gatewayTokenEncrypted: app.get(CryptoService).encryptString('pm_x', owner.tenantId),
        isDefault: true,
      },
    });
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId, {
      unitPrice: 100,
    });
    await http().post(`/invoices/${invoiceId}/issue`).set(auth).expect(200);
    const intent = `pi_min_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    jest
      .spyOn(gateway, 'charge')
      .mockResolvedValueOnce({ gatewayPaymentId: intent, status: 'processing' });
    await http().post(`/payments/invoices/${invoiceId}/charge`).set(auth).send({}).expect(200);
    const confirm = (newStatus: 'succeeded' | 'failed') =>
      payments.syncFromWebhook({
        tenantId: owner.tenantId,
        gatewayPaymentId: intent,
        newStatus,
        ...(newStatus === 'succeeded' ? { paidAt: new Date() } : {}),
      });
    return { customerId, invoiceId, intent, confirm };
  }

  /** Cobrada dos veces: en efectivo y con la tarjeta. */
  async function overpaidInvoice(t: Tenant) {
    const c = await chargingInvoice(t);
    await http()
      .post(`/invoices/${c.invoiceId}/mark-paid`)
      .set(t.auth)
      .send({ amount: 121, methodType: 'cash', overridePaymentInFlight: true })
      .expect(200);
    await c.confirm('succeeded');
    return c;
  }

  const snapshot = async (invoiceId: string) => {
    const i = await admin.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const creditNotes = await admin.invoice.count({ where: { rectifiesInvoiceId: invoiceId } });
    return {
      status: i.status,
      amountPaid: Number(i.amountPaid),
      amountRefunded: Number(i.amountRefunded),
      creditNotes,
    };
  };

  const refundWorks = () =>
    jest
      .spyOn(gateway, 'refund')
      .mockResolvedValue({ gatewayRefundId: `re_${Date.now()}`, status: 'succeeded' });

  it('devolver lo cobrado de más no toca el estado de la factura ni la rectifica', async () => {
    const t = await tenant('excess');
    const c = await overpaidInvoice(t);
    const spy = refundWorks();
    const dto = await http().get(`/invoices/${c.invoiceId}`).set(t.auth).expect(200);
    expect(dto.body.amountOverpaid).toBe(121);

    // Mientras haya dinero de más, una devolución normal no se admite.
    const normal = await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 121 })
      .expect(400);
    expect(normal.body.code).toBe('overpayment_pending_refund');
    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 122, excess: true })
      .expect(400);
    expect(spy).not.toHaveBeenCalled();

    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 121, excess: true })
      .expect(200);
    await sleep(500);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0].gatewayPaymentId).toBe(c.intent);
    expect(await snapshot(c.invoiceId)).toEqual({
      status: 'paid',
      amountPaid: 121,
      amountRefunded: 0,
      creditNotes: 0,
    });
    // No queda nada de más y la devolución normal sigue siendo posible.
    const options = await http()
      .get(`/invoices/${c.invoiceId}/refund-options`)
      .set(t.auth)
      .expect(200);
    expect(options.body).toMatchObject({ excess: 0, refundable: 121 });
    // El aviso de la pasarela por la misma devolución no la cuenta otra vez.
    await payments.syncRefundFromWebhook({
      tenantId: t.owner.tenantId,
      gatewayPaymentId: c.intent,
      amountRefunded: 121,
    });
    expect((await snapshot(c.invoiceId)).amountRefunded).toBe(0);
    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 121, excess: true })
      .expect(400);
  });

  it('el duplicado devuelto desde la pasarela tampoco rectifica la factura', async () => {
    const t = await tenant('excext');
    const c = await overpaidInvoice(t);
    await payments.syncRefundFromWebhook({
      tenantId: t.owner.tenantId,
      gatewayPaymentId: c.intent,
      amountRefunded: 121,
    });
    await sleep(500);
    expect(await snapshot(c.invoiceId)).toEqual({
      status: 'paid',
      amountPaid: 121,
      amountRefunded: 0,
      creditNotes: 0,
    });
  });

  it('un cobro que entra en una factura anulada se devuelve desde ella', async () => {
    const t = await tenant('excvoid');
    const c = await chargingInvoice(t);
    await c.confirm('failed');
    await http()
      .post(`/invoices/${c.invoiceId}/cancel`)
      .set(t.auth)
      .send({ reason: 'No procede' })
      .expect(200);
    await c.confirm('succeeded');
    const before = await snapshot(c.invoiceId);
    expect(before).toMatchObject({ status: 'rectified', amountPaid: 121 });
    refundWorks();
    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 121, excess: true })
      .expect(200);
    await sleep(500);
    expect(await snapshot(c.invoiceId)).toEqual({ ...before, amountPaid: 0 });
  });

  it('una disputa sobre un cobro devuelto en parte revierte lo que quedaba', async () => {
    const t = await tenant('dispart');
    const c = await chargingInvoice(t);
    await c.confirm('succeeded');
    refundWorks();
    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 21 })
      .expect(200);
    await sleep(500);
    await payments.syncDisputeFromWebhook({
      tenantId: t.owner.tenantId,
      gatewayPaymentId: c.intent,
      reason: 'fraudulent',
    });
    const payment = await admin.payment.findFirstOrThrow({ where: { invoiceId: c.invoiceId } });
    expect(payment.status).toBe('failed');
    expect(payment.returnedAt).not.toBeNull();
    expect(await snapshot(c.invoiceId)).toMatchObject({
      status: 'partially_refunded',
      amountPaid: 21,
      amountRefunded: 21,
    });
    const notices = await admin.notification.count({
      where: { tenantId: t.owner.tenantId, type: 'payment.refund_review' },
    });
    expect(notices).toBe(1);

    // Disputa ganada: vuelve a contar lo que se había retirado.
    await payments.syncDisputeClosedFromWebhook({
      tenantId: t.owner.tenantId,
      gatewayPaymentId: c.intent,
      status: 'won',
    });
    await sleep(500);
    const restored = await admin.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(restored.status).toBe('partially_refunded');
    expect((await snapshot(c.invoiceId)).amountPaid).toBe(121);
  });

  it('avisa una vez si la pasarela da por fallida una devolución', async () => {
    const t = await tenant('refail');
    const stamp = Date.now();
    const accountId = `acct_stub_rf${stamp}`;
    await admin.tenantStripeAccount.create({
      data: { tenantId: t.owner.tenantId, stripeAccountId: accountId, chargesEnabled: true },
    });
    const c = await chargingInvoice(t);
    await c.confirm('succeeded');
    const refundId = `re_fail_${stamp}`;
    jest
      .spyOn(gateway, 'refund')
      .mockResolvedValue({ gatewayRefundId: refundId, status: 'succeeded' });
    await http()
      .post(`/invoices/${c.invoiceId}/refund`)
      .set(t.auth)
      .send({ amount: 21 })
      .expect(200);

    const stripe = new StripeSDK('sk_test_dummy');
    const secret = app.get(ConfigService).get<string>('STRIPE_CONNECT_WEBHOOK_SECRET') as string;
    const send = (id: string, type: string) => {
      const payload = JSON.stringify({
        id,
        type,
        account: accountId,
        data: {
          object: {
            id: refundId,
            object: 'refund',
            status: 'failed',
            amount: 2100,
            payment_intent: c.intent,
          },
        },
      });
      return http()
        .post('/webhooks/stripe-connect')
        .set('stripe-signature', stripe.webhooks.generateTestHeaderString({ payload, secret }))
        .set('content-type', 'application/json')
        .send(payload);
    };
    await send(`evt_rf1_${stamp}`, 'refund.failed').expect(200);
    await send(`evt_rf2_${stamp}`, 'charge.refund.updated').expect(200);
    const notices = await admin.notification.findMany({
      where: { tenantId: t.owner.tenantId, type: 'payment.refund_review' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain(refundId);
  });

  it('GoCardless: devolución fallida avisada y mandato cancelado dado de baja', async () => {
    const t = await tenant('gcmand');
    const secret = 'whsec_menores_123456';
    await http()
      .put('/settings/gocardless')
      .set(t.auth)
      .send({
        accessToken: 'sandbox_token_menores_123456',
        webhookSecret: secret,
        environment: 'sandbox',
        enabled: true,
      })
      .expect(200);
    const customerId = await createCustomer(app, t.owner.accessToken);
    const mandate = await admin.paymentMethod.create({
      data: {
        tenantId: t.owner.tenantId,
        customerId,
        type: 'sepa_debit',
        gateway: 'gocardless',
        gatewayTokenEncrypted: app.get(CryptoService).encryptString('MD123', t.owner.tenantId),
        isDefault: true,
      },
    });
    const invoiceId = await createDraftInvoice(app, t.owner.accessToken, customerId);
    await http().post(`/invoices/${invoiceId}/issue`).set(t.auth).expect(200);
    await admin.invoiceRefund.create({
      data: {
        tenantId: t.owner.tenantId,
        invoiceId,
        amount: 10,
        via: 'gateway',
        gatewayRefundId: 'RF123',
      },
    });
    const stamp = Date.now();
    const body = JSON.stringify({
      events: [
        {
          id: `EV1${stamp}`,
          resource_type: 'mandates',
          action: 'cancelled',
          links: { mandate: 'MD123' },
        },
        {
          id: `EV2${stamp}`,
          resource_type: 'refunds',
          action: 'failed',
          links: { refund: 'RF123' },
        },
      ],
    });
    await http()
      .post(`/webhooks/gocardless/${t.owner.tenantId}`)
      .set('webhook-signature', createHmac('sha256', secret).update(body).digest('hex'))
      .set('content-type', 'application/json')
      .send(body)
      .expect(200);
    const after = await admin.paymentMethod.findUniqueOrThrow({ where: { id: mandate.id } });
    expect(after.deletedAt).not.toBeNull();
    const types = (
      await admin.notification.findMany({ where: { tenantId: t.owner.tenantId } })
    ).map((n) => n.type);
    expect(types).toContain('payment.mandate_cancelled');
    expect(types).toContain('payment.refund_review');
  });

  async function book(suffix: string) {
    const t = await tenant(suffix);
    await createFacilityWithUnits(app, t.owner.accessToken, { unitsCount: 1 });
    const avail = await http().get(`/public/move-in/book/${t.owner.slug}/availability`);
    const facility = avail.body.facilities[0];
    const booking = await http()
      .post(`/public/move-in/book/${t.owner.slug}`)
      .send({
        facilityId: facility.id,
        unitTypeId: facility.unitTypes[0].id,
        startDate: madridToday(),
        customer: {
          phone: '600000000',
          documentNumber: '12345678Z',
          firstName: 'Lucía',
          lastName: 'Pardo',
          email: `men-${suffix}-${Date.now()}@e2e.local`,
        },
      })
      .expect(201);
    const token = booking.body.signingToken as string;
    await http()
      .post(`/public/move-in/sign/${token}`)
      .send({
        immediateStart: true,
        signerName: 'Lucía Pardo',
        method: 'typed',
        typedSignature: 'Lucía Pardo',
        accept: true,
        generalTermsHash: await generalTermsHash(app, token),
      })
      .expect(201);
    const contractId = booking.body.contractId as string;
    const invoice = await admin.invoice.findFirstOrThrow({
      where: { contractId, kind: 'invoice' },
    });
    return { t, contractId, invoiceId: invoice.id };
  }

  it('una reserva con un cobro a medias no caduca sola y se avisa una vez', async () => {
    const b = await book('partexp');
    await http()
      .post(`/invoices/${b.invoiceId}/mark-paid`)
      .set(b.t.auth)
      .send({ amount: 10, methodType: 'cash' })
      .expect(200);
    await admin.contract.update({
      where: { id: b.contractId },
      data: { firstPaymentDeadline: new Date(Date.now() - 3_600_000) },
    });
    await app.get(SignaturesService).expireUnpaidBookings();
    await app.get(SignaturesService).expireUnpaidBookings();
    const contract = await admin.contract.findUniqueOrThrow({ where: { id: b.contractId } });
    expect(contract.status).not.toBe('cancelled');
    const notices = await admin.notification.count({
      where: { tenantId: b.t.owner.tenantId, type: 'booking.partial_payment' },
    });
    expect(notices).toBe(1);
  });

  it('cancelar un contrato con un cobro en curso avisa, y otra vez si el cobro entra', async () => {
    const b = await book('cancelfl');
    const intent = `pi_cancel_${Date.now()}`;
    const contract = await admin.contract.findUniqueOrThrow({ where: { id: b.contractId } });
    await admin.payment.create({
      data: {
        tenantId: b.t.owner.tenantId,
        invoiceId: b.invoiceId,
        customerId: contract.customerId,
        amount: 1,
        currency: 'EUR',
        status: 'processing',
        methodType: 'card',
        gateway: 'stripe',
        gatewayPaymentId: intent,
      },
    });
    await http()
      .post(`/contracts/${b.contractId}/cancel`)
      .set(b.t.auth)
      .send({ reason: 'No sigue' })
      .expect(200);
    const count = () =>
      admin.notification.count({
        where: { tenantId: b.t.owner.tenantId, type: 'contract.cancelled_with_money' },
      });
    expect(await count()).toBe(1);
    await payments.syncFromWebhook({
      tenantId: b.t.owner.tenantId,
      gatewayPaymentId: intent,
      newStatus: 'succeeded',
      paidAt: new Date(),
    });
    await sleep(800);
    expect(await count()).toBe(2);
  });

  it('Redsys: una notificación que no se puede verificar avisa una vez', async () => {
    const t = await tenant('redsig');
    await http()
      .put('/settings/redsys')
      .set(t.auth)
      .send({
        merchantCode: '999008881',
        terminal: '1',
        secretKey: TEST_KEY,
        environment: 'test',
        enabled: true,
      })
      .expect(200);
    const customerId = await createCustomer(app, t.owner.accessToken);
    const invoiceId = await createDraftInvoice(app, t.owner.accessToken, customerId);
    await http().post(`/invoices/${invoiceId}/issue`).set(t.auth).expect(200);
    const redirect = await http()
      .post(`/settings/redsys/invoices/${invoiceId}/redirect`)
      .set(t.auth)
      .send({})
      .expect(200);
    const sent = JSON.parse(
      Buffer.from(redirect.body.merchantParameters as string, 'base64').toString('utf8'),
    ) as Record<string, string>;
    const order = sent.DS_MERCHANT_ORDER!;
    const notif = encodeMerchantParameters({ Ds_Order: order, Ds_Response: '0000' });
    const bad = signRequest(notif, order, 'sq7HjrUOBfKmC576ILgskD5srU870gJ8');
    for (let i = 0; i < 2; i += 1) {
      await http()
        .post('/webhooks/redsys')
        .send({ Ds_MerchantParameters: notif, Ds_Signature: bad });
    }
    expect((await snapshot(invoiceId)).status).toBe('issued');
    const notices = await admin.notification.count({
      where: { tenantId: t.owner.tenantId, type: 'payment.redsys_unverified' },
    });
    expect(notices).toBe(1);
  });

  it('cancelar una venta en efectivo y cerrar la caja a la vez: nunca sin devolver', async () => {
    const t = await tenant('salecash');
    const { facilityId } = await createFacilityWithUnits(app, t.owner.accessToken, {
      unitsCount: 1,
    });
    const customerId = await createCustomer(app, t.owner.accessToken);
    const product = await http()
      .post('/products')
      .set(t.auth)
      .send({ sku: 'CANDADO', name: 'Candado', price: 10 })
      .expect(201);
    await http()
      .put(`/products/${product.body.id}/stock`)
      .set(t.auth)
      .send({ facilityId, quantity: 10 })
      .expect(200);
    const sale = await http()
      .post('/product-sales')
      .set(t.auth)
      .send({
        facilityId,
        customerId,
        items: [{ productId: product.body.id, quantity: 1 }],
        paymentMethod: 'cash',
      })
      .expect(201);

    const stock = app.get(ProductStockService);
    const restore = stock.restoreInTx.bind(stock);
    let closing: Promise<{ status: number }> | null = null;
    jest.spyOn(stock, 'restoreInTx').mockImplementationOnce(async (tx, args) => {
      closing = http()
        .post('/cash/close')
        .set(t.auth)
        .send({ date: madridToday(), countedCash: 12.1 })
        .then((r) => ({ status: r.status }));
      await sleep(1500);
      return restore(tx, args);
    });
    await http().post(`/product-sales/${sale.body.id}/cancel`).set(t.auth).send({});
    await closing;

    const after = await admin.productSale.findUniqueOrThrow({ where: { id: sale.body.id } });
    const invoice = await admin.invoice.findUniqueOrThrow({ where: { id: sale.body.invoiceId } });
    if (after.status === 'cancelled') {
      expect(Number(invoice.amountRefunded)).toBeCloseTo(Number(invoice.total));
    } else {
      expect(Number(invoice.amountRefunded)).toBe(0);
    }

    // Dos cancelaciones a la vez no reponen el stock dos veces.
    const left = await http().get(`/products/${product.body.id}/stock`).set(t.auth).expect(200);
    expect(left.body[0].quantity).toBe(after.status === 'cancelled' ? 10 : 9);
  });
});
