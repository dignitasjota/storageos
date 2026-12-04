import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaClient } from '@storageos/database';
import StripeSDK from 'stripe';
import request from 'supertest';

import { zonedMonthStart } from '../src/common/format';
import { DOMAIN_EVENTS } from '../src/modules/automations/domain-events';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from '../src/modules/payments/payment-gateway.interface';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridMonthStart } from './helpers/madrid-date';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL ?? '';

/** Arreglos de «Comisión por cobros con tarjeta» (revisión del 2026-12-04). */
describe('Comisión por cobros con tarjeta: arreglos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  let superAdminId: string;
  let originalFee = 2;
  const http = () => request(app.getHttpServer());
  const stamp = Date.now();

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('feefix');
    superAdminId = admin.id;
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await db.platformPaymentSettings.updateMany({ data: { applicationFeePct: originalFee } });
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  /** Cobro con tarjeta en la cuenta del tenant, con su comisión. */
  function feePayment(
    tenantId: string,
    data: Partial<{
      status: 'succeeded' | 'partially_refunded' | 'refunded' | 'failed';
      paidAt: Date;
      refundedAmount: number;
      applicationFeeRefunded: number;
      returnedAt: Date;
      stripeAccountId: string;
      gatewayPaymentId: string;
      invoiceId: string;
    }> = {},
  ) {
    return db.payment.create({
      data: {
        tenantId,
        amount: 121,
        currency: 'EUR',
        status: data.status ?? 'succeeded',
        methodType: 'card',
        gateway: 'stripe',
        stripeAccountId: data.stripeAccountId ?? `acct_fee_${stamp}`,
        gatewayPaymentId: data.gatewayPaymentId ?? `pi_fee_${stamp}_${Math.random()}`,
        applicationFeeAmount: 2.42,
        applicationFeeRefunded: data.applicationFeeRefunded ?? 0,
        refundedAmount: data.refundedAmount ?? 0,
        paidAt: data.paidAt ?? new Date(),
        ...(data.returnedAt ? { returnedAt: data.returnedAt } : {}),
        ...(data.invoiceId ? { invoiceId: data.invoiceId } : {}),
      },
    });
  }

  it('el porcentaje vacío o con más de dos decimales no se guarda y el registro guarda el anterior', async () => {
    await http().put('/admin/payment-settings').set(auth).send({}).expect(400);
    await http()
      .put('/admin/payment-settings')
      .set(auth)
      .send({ applicationFeePct: 1.239 })
      .expect(400);
    const before = (await http().get('/admin/payment-settings').set(auth).expect(200)).body
      .applicationFeePct as number;
    originalFee = before;
    await http()
      .put('/admin/payment-settings')
      .set(auth)
      .send({ applicationFeePct: 2.5 })
      .expect(200);
    const log = await db.superAdminAuditLog.findFirst({
      where: { superAdminId, action: 'admin.payment_settings.updated' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(log?.changes).toMatchObject({
      previousApplicationFeePct: before,
      applicationFeePct: 2.5,
    });

    const owner = await registerVerifiedUser(app, 'feefixa');
    await http()
      .put(`/admin/payment-settings/tenants/${owner.tenantId}`)
      .set(auth)
      .send({ applicationFeePct: 1.555 })
      .expect(400);
    await http()
      .put(`/admin/payment-settings/tenants/${owner.tenantId}`)
      .set(auth)
      .send({ applicationFeePct: 1.5 })
      .expect(200);
    const tenantLog = await db.superAdminAuditLog.findFirst({
      where: { superAdminId, action: 'admin.payment_settings.tenant_fee_changed' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(tenantLog?.changes).toMatchObject({
      previousApplicationFeePct: null,
      applicationFeePct: 1.5,
    });
  });

  it('cuenta los tenants que cobran con su Stripe y avisa de una comisión propia que no se aplica', async () => {
    const charging = await registerVerifiedUser(app, 'feefixb');
    const connectedOnly = await registerVerifiedUser(app, 'feefixc');
    const before = (await http().get('/admin/payment-settings').set(auth).expect(200)).body as {
      connectedTenants: number;
      generalFeeTenants: number;
    };
    await db.tenantStripeAccount.create({
      data: {
        tenantId: charging.tenantId,
        stripeAccountId: `acct_b_${stamp}`,
        chargesEnabled: true,
      },
    });
    await db.tenant.update({ where: { id: charging.tenantId }, data: { cardProvider: 'stripe' } });
    // Cuenta conectada pero la tarjeta va por Redsys: no paga comisión.
    await db.tenantStripeAccount.create({
      data: {
        tenantId: connectedOnly.tenantId,
        stripeAccountId: `acct_c_${stamp}`,
        chargesEnabled: true,
      },
    });
    const after = (await http().get('/admin/payment-settings').set(auth).expect(200)).body as {
      connectedTenants: number;
      generalFeeTenants: number;
    };
    expect(after.connectedTenants).toBe(before.connectedTenants + 1);
    expect(after.generalFeeTenants).toBe(before.generalFeeTenants + 1);

    const list = await http()
      .put(`/admin/payment-settings/tenants/${connectedOnly.tenantId}`)
      .set(auth)
      .send({ applicationFeePct: 1 })
      .expect(200);
    expect(
      list.body.find((t: { tenantId: string }) => t.tenantId === connectedOnly.tenantId),
    ).toMatchObject({ applicationFeePct: 1, chargesWithStripe: false });
    const withOwn = await http()
      .put(`/admin/payment-settings/tenants/${charging.tenantId}`)
      .set(auth)
      .send({ applicationFeePct: 1 })
      .expect(200);
    expect(
      withOwn.body.find((t: { tenantId: string }) => t.tenantId === charging.tenantId),
    ).toMatchObject({ chargesWithStripe: true });
    const counted = (await http().get('/admin/payment-settings').set(auth).expect(200)).body as {
      generalFeeTenants: number;
    };
    expect(counted.generalFeeTenants).toBe(before.generalFeeTenants);
  });

  it('el informe resta la comisión devuelta, conserva la de los contracargos, corta el mes en hora de España y deja fuera el negocio propio', async () => {
    const owner = await registerVerifiedUser(app, 'feefixd');
    const t = owner.tenantId;
    // Cobrado entero, devuelto a medias, devuelto entero y con contracargo.
    await feePayment(t);
    await feePayment(t, {
      status: 'partially_refunded',
      refundedAmount: 60.5,
      applicationFeeRefunded: 1.21,
    });
    await feePayment(t, { status: 'refunded', refundedAmount: 121, applicationFeeRefunded: 2.42 });
    await feePayment(t, { status: 'failed', returnedAt: new Date() });
    // Un cobro que nunca se llegó a cobrar no cuenta.
    await db.payment.create({
      data: {
        tenantId: t,
        amount: 121,
        status: 'failed',
        methodType: 'card',
        gateway: 'stripe',
        applicationFeeAmount: 2.42,
      },
    });
    // El día 1 del mes más antiguo del informe a las 00:30 de Madrid.
    const first = madridMonthStart(-2);
    const firstStart = zonedMonthStart(first.getUTCFullYear(), first.getUTCMonth() + 1);
    await feePayment(t, { paidAt: new Date(firstStart.getTime() + 30 * 60_000) });

    // Negocio propio de la plataforma: no es un ingreso.
    const own = await registerVerifiedUser(app, 'feefixe');
    await feePayment(own.tenantId);
    const billing = await db.platformBillingSettings.findFirst();
    const previousOwn = billing?.ownTenantId ?? null;
    if (billing) {
      await db.platformBillingSettings.update({
        where: { id: billing.id },
        data: { ownTenantId: own.tenantId },
      });
    } else {
      await db.platformBillingSettings.create({ data: { ownTenantId: own.tenantId } });
    }
    try {
      const report = (
        await http().get('/admin/payment-settings/fee-report?months=3').set(auth).expect(200)
      ).body as {
        months: { month: string; fee: number; charges: number }[];
        topTenants: { tenantId: string; fee: number }[];
      };
      expect(report.months).toHaveLength(3);
      expect(report.months[0]!.month).toBe(first.toISOString().slice(0, 7));
      expect(report.months[0]!.fee).toBeGreaterThanOrEqual(2.42);
      // 2,42 + 1,21 + 0 + 2,42 (contracargo) + 2,42 (día 1) = 8,47.
      expect(report.topTenants.find((x) => x.tenantId === t)?.fee).toBe(8.47);
      expect(report.topTenants.some((x) => x.tenantId === own.tenantId)).toBe(false);
    } finally {
      await db.platformBillingSettings.updateMany({ data: { ownTenantId: previousOwn } });
    }
  });

  it('un reembolso desde la app devuelve su parte de la comisión y la anota en el pago', async () => {
    const owner = await registerVerifiedUser(app, 'feefixf');
    const authT = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);
    const invoiceId = await createDraftInvoice(app, owner.accessToken, customerId);
    await http().post(`/invoices/${invoiceId}/issue`).set(authT).expect(200);
    const account = `acct_f_${stamp}`;
    const payment = await feePayment(owner.tenantId, {
      invoiceId,
      stripeAccountId: account,
      gatewayPaymentId: `pi_f_${stamp}`,
    });
    await db.payment.update({ where: { id: payment.id }, data: { customerId } });
    await db.invoice.update({
      where: { id: invoiceId },
      data: { status: 'paid', amountPaid: 121, paidAt: new Date() },
    });
    const gateway = app.get<PaymentGateway>(PAYMENT_GATEWAY);
    const spy = jest.spyOn(gateway, 'refund').mockResolvedValue({
      gatewayRefundId: `re_f_${stamp}`,
      status: 'succeeded',
      applicationFeeRefundedCents: 121,
    });
    try {
      await http()
        .post(`/invoices/${invoiceId}/refund`)
        .set(authT)
        .send({ amount: 60.5, reason: 'Devolución parcial' })
        .expect(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          stripeAccount: account,
          amountCents: 6050,
          applicationFeeRefundCents: 121,
        }),
      );
    } finally {
      spy.mockRestore();
    }
    const after = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(Number(after.applicationFeeRefunded)).toBe(1.21);
    expect(after.status).toBe('partially_refunded');
  });

  it('una comisión que Stripe no devolvió avisa al super admin', async () => {
    const owner = await registerVerifiedUser(app, 'feefixg');
    await app.get(EventEmitter2).emitAsync(DOMAIN_EVENTS.platform_fee_refund_failed, {
      tenantId: owner.tenantId,
      paymentId: owner.tenantId,
      invoiceId: owner.tenantId,
      amount: 2.42,
    });
    const notice = await db.superAdminNotification.findFirst({
      where: { type: 'platform_fee.refund_failed', link: `/admin/tenants/${owner.tenantId}` },
    });
    expect(notice?.body).toContain('2,42');
    await db.superAdminNotification.deleteMany({ where: { id: notice!.id } });
  });

  it('un contracargo de un tenant que desconectó su Stripe se aplica igual', async () => {
    const owner = await registerVerifiedUser(app, 'feefixh');
    const account = `acct_gone_${stamp}`;
    const intentId = `pi_gone_${stamp}`;
    const payment = await feePayment(owner.tenantId, {
      stripeAccountId: account,
      gatewayPaymentId: intentId,
    });
    const stripe = new StripeSDK('sk_test_dummy');
    const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET ?? 'whsec_connect_dummy';
    const payload = JSON.stringify({
      id: `evt_gone_${stamp}`,
      type: 'charge.dispute.created',
      account,
      data: { object: { id: 'dp_x', payment_intent: intentId, reason: 'fraudulent' } },
    });
    await http()
      .post('/webhooks/stripe-connect')
      .set('stripe-signature', stripe.webhooks.generateTestHeaderString({ payload, secret }))
      .set('content-type', 'application/json')
      .send(payload)
      .expect(200);
    const after = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after.status).toBe('failed');
    expect(after.returnedAt).not.toBeNull();
  });
});
