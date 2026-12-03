import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformRedsysService } from '../src/modules/billing-saas/platform-redsys/platform-redsys.service';
import {
  decodeMerchantParameters,
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'platform-redsys-fixes@e2e.local';
const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';
const DAY = 86_400_000;

/** Arreglos del TPV Redsys de la plataforma (revisión de 2026-12-09). */
describe('TPV Redsys de la plataforma: arreglos (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminToken: string;
  let service: PlatformRedsysService;
  const http = () => request(app.getHttpServer());
  const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Redsys arreglos',
        role: 'superadmin',
      },
    });
    await admin.platformRedsysSettings.deleteMany({});
    app = await createTestApp();
    service = app.get(PlatformRedsysService);
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    adminToken = login.body.accessToken;
  });

  afterAll(async () => {
    await admin.platformRedsysSettings.deleteMany({});
    await app.close();
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.platformCoupon.deleteMany({ where: { code: { startsWith: 'E2ERSF' } } });
    await admin.subscriptionAddon.deleteMany({ where: { slug: { startsWith: 'e2e-rsf-' } } });
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  async function configure(over: Record<string, unknown> = {}) {
    const res = await http()
      .put('/admin/platform-redsys/settings')
      .set(asAdmin())
      .send({
        merchantCode: '999008881',
        terminal: '1',
        secretKey: TEST_KEY,
        environment: 'test',
        enabled: true,
        bizumEnabled: true,
        cardOnFileEnabled: true,
        ...over,
      });
    expect(res.status).toBe(200);
  }

  function signed(order: string, fields: Record<string, string>) {
    const mp = encodeMerchantParameters({ Ds_Order: order, ...fields });
    return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, order, TEST_KEY) };
  }

  async function redirect(token: string, body: Record<string, unknown> = { payMethod: 'card' }) {
    const res = await http()
      .post('/settings/saas-billing/redsys/redirect')
      .set({ Authorization: `Bearer ${token}` })
      .send(body);
    return res;
  }

  async function payAndSaveCard(token: string, identifier: string): Promise<void> {
    const res = await redirect(token, { payMethod: 'card', saveCard: true });
    expect(res.status).toBe(200);
    const order = decodeMerchantParameters(res.body.merchantParameters).DS_MERCHANT_ORDER as string;
    await http()
      .post('/webhooks/redsys/platform')
      .send(
        signed(order, {
          Ds_Response: '0000',
          Ds_Merchant_Identifier: identifier,
          Ds_Merchant_Cof_Txnid: 'TXN1',
          Ds_Card_Number: '454881******0003',
          Ds_ExpiryDate: '2912',
          Ds_Card_Brand: '1',
        }),
      )
      .expect(200);
  }

  async function makeDue(tenantId: string, daysAgo = 10): Promise<void> {
    await admin.tenantSubscription.update({
      where: { tenantId },
      data: { currentPeriodEnd: new Date(Date.now() - daysAgo * DAY), status: 'active' },
    });
  }

  const autoOrders = (tenantId: string) =>
    admin.platformRedsysOrder.findMany({
      where: { tenantId, kind: 'auto' },
      orderBy: { createdAt: 'asc' },
    });

  it('clave, comercio y terminal imposibles no se guardan; la clave no vuelve', async () => {
    const base = {
      merchantCode: '999008881',
      terminal: '1',
      environment: 'test',
      enabled: true,
    };
    const badKey = await http()
      .put('/admin/platform-redsys/settings')
      .set(asAdmin())
      .send({ ...base, secretKey: 'clave-copiada-mal-del-banco' });
    expect(badKey.status).toBe(400);
    expect(badKey.body.message).toMatch(/32 caracteres/);
    const badMerchant = await http()
      .put('/admin/platform-redsys/settings')
      .set(asAdmin())
      .send({ ...base, merchantCode: 'abc 123', secretKey: TEST_KEY });
    expect(badMerchant.status).toBe(400);
    const badTerminal = await http()
      .put('/admin/platform-redsys/settings')
      .set(asAdmin())
      .send({ ...base, terminal: 'ab', secretKey: TEST_KEY });
    expect(badTerminal.status).toBe(400);

    await configure();
    // El registro dice qué cambió, sin la clave.
    const log = await admin.superAdminAuditLog.findFirst({
      where: { action: 'admin.platform_redsys.settings_updated' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(JSON.stringify(log?.changes)).toContain('secretKeyChanged');
    expect(JSON.stringify(log?.changes)).not.toContain(TEST_KEY);

    // Un cuerpo ilegible o un pedido raro en el aviso: 200 sin hacer nada.
    await http()
      .post('/webhooks/redsys/platform')
      .set('content-type', 'application/json')
      .send('{roto')
      .expect(200);
    const nul = encodeMerchantParameters({ Ds_Order: 'AB\u0000CD', Ds_Response: '0000' });
    await http()
      .post('/webhooks/redsys/platform')
      .send({ Ds_MerchantParameters: nul, Ds_Signature: 'x' })
      .expect(200);
  });

  it('cobro sin respuesta: a las 48 h avisa una vez, sale en «Hoy» y lo resuelve el super admin', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfnoresp');
    await payAndSaveCard(owner.accessToken, 'stub-noresponse-card');
    await makeDue(owner.tenantId);
    await service.runAutoCharges();
    let orders = await autoOrders(owner.tenantId);
    expect(orders.map((o) => o.status)).toEqual(['charging']);

    // Antes de las 48 h no se avisa; nunca se vuelve a cobrar.
    expect(await service.notifyUnanswered()).toBe(0);
    await admin.platformRedsysOrder.update({
      where: { order: orders[0]!.order },
      data: { createdAt: new Date(Date.now() - 49 * 3_600_000) },
    });
    await service.runAutoCharges();
    expect(await autoOrders(owner.tenantId)).toHaveLength(1);
    expect(await service.notifyUnanswered()).toBeGreaterThanOrEqual(1);
    expect(await service.notifyUnanswered()).toBe(0);
    const notes = await admin.superAdminNotification.count({
      where: {
        type: 'platform_redsys.charge_unanswered',
        body: { contains: orders[0]!.order },
      },
    });
    expect(notes).toBe(1);

    // Cobros pendientes: no es impago, «cobro sin respuesta».
    const receivables = await http().get('/admin/billing/receivables').set(asAdmin());
    const row = receivables.body.tenants.find(
      (t: { tenantId: string }) => t.tenantId === owner.tenantId,
    );
    expect(row?.collecting).toBe('redsys_unanswered');
    expect(row?.pendingAmount).toBe(0);

    // «Hoy» lo lista.
    const today = await http().get('/admin/today?fresh=1').set(asAdmin());
    expect(
      today.body.redsysUnanswered.some((r: { order: string }) => r.order === orders[0]!.order),
    ).toBe(true);

    // «No se cobró»: fallido y, en la siguiente pasada, se vuelve a intentar.
    const no = await http()
      .post(`/admin/platform-redsys/orders/${orders[0]!.order}/resolve`)
      .set(asAdmin())
      .send({ charged: false });
    expect(no.status).toBe(200);
    expect(no.body.status).toBe('failed');
    await http()
      .post(`/admin/platform-redsys/orders/${orders[0]!.order}/resolve`)
      .set(asAdmin())
      .send({ charged: false })
      .expect(409);
    await service.runAutoCharges();
    orders = await autoOrders(owner.tenantId);
    expect(orders.map((o) => o.status)).toEqual(['failed', 'charging']);

    // «Se cobró»: registra el pago con su pedido.
    const yes = await http()
      .post(`/admin/platform-redsys/orders/${orders[1]!.order}/resolve`)
      .set(asAdmin())
      .send({ charged: true });
    expect(yes.status).toBe(200);
    expect(yes.body.paymentId).toBeTruthy();
    const payments = await admin.tenantSubscriptionPayment.count({
      where: { tenantId: owner.tenantId, description: { contains: orders[1]!.order } },
    });
    expect(payments).toBe(1);
  });

  it('cobrado pero sin registrar: no se vuelve a cobrar; se reintenta el registro', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfunreg');
    await payAndSaveCard(owner.accessToken, 'stub-ok-card');
    await makeDue(owner.tenantId);
    const billing = app.get(BillingSaasService);
    const spy = jest
      .spyOn(billing, 'recordManualPayment')
      .mockRejectedValueOnce(new Error('la base no responde'));
    await service.runAutoCharges();
    spy.mockRestore();
    let orders = await autoOrders(owner.tenantId);
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ status: 'paid', paymentId: null });
    expect(orders[0]!.registerError).toMatch(/no responde/);

    // Dos días después la tarea no vuelve a cargar la tarjeta.
    await admin.platformRedsysOrder.update({
      where: { order: orders[0]!.order },
      data: {
        createdAt: new Date(Date.now() - 3 * DAY),
        paidAt: new Date(Date.now() - 3 * DAY),
      },
    });
    await service.runAutoCharges();
    expect(await autoOrders(owner.tenantId)).toHaveLength(1);

    // El reintento del registro lo registra una vez.
    await admin.$executeRaw`DELETE FROM security_alert_states WHERE kind = 'platform_redsys_retry_register'`;
    expect(await service.retryUnregistered()).toBeGreaterThanOrEqual(1);
    orders = await autoOrders(owner.tenantId);
    expect(orders[0]!.paymentId).toBeTruthy();
    expect(
      await admin.tenantSubscriptionPayment.count({
        where: { tenantId: owner.tenantId, description: { contains: orders[0]!.order } },
      }),
    ).toBe(1);
  });

  it('un tenant con un fallo no corta el cobro de los demás', async () => {
    await configure();
    const a = await registerVerifiedUser(app, 'rsfbroken');
    const b = await registerVerifiedUser(app, 'rsfokafter');
    await payAndSaveCard(a.accessToken, 'stub-ok-a');
    await payAndSaveCard(b.accessToken, 'stub-ok-b');
    await makeDue(a.tenantId);
    await makeDue(b.tenantId);
    await admin.platformRedsysCard.update({
      where: { tenantId: a.tenantId },
      data: { identifierEncrypted: 'roto' },
    });
    const res = await service.runAutoCharges();
    expect(res.errors).toBeGreaterThanOrEqual(1);
    expect((await autoOrders(b.tenantId)).map((o) => o.status)).toEqual(['paid']);
  });

  it('aviso sin código, aprobado tras denegado e importe que no cuadra', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfnotif');
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { billingCycle: 'yearly' },
    });
    const res = await redirect(owner.accessToken);
    const order = decodeMerchantParameters(res.body.merchantParameters).DS_MERCHANT_ORDER as string;
    const amount = decodeMerchantParameters(res.body.merchantParameters)
      .DS_MERCHANT_AMOUNT as string;

    // Sin Ds_Response: no cuenta como cobrado.
    await http().post('/webhooks/redsys/platform').send(signed(order, {})).expect(200);
    let row = await admin.platformRedsysOrder.findUniqueOrThrow({ where: { order } });
    expect(row.status).toBe('failed');

    // Importe distinto: no se registra y se avisa.
    await http()
      .post('/webhooks/redsys/platform')
      .send(signed(order, { Ds_Response: '0000', Ds_Amount: '1' }))
      .expect(200);
    row = await admin.platformRedsysOrder.findUniqueOrThrow({ where: { order } });
    expect(row.status).toBe('failed');
    expect(row.reviewNotifiedAt).toBeTruthy();

    // Aprobado del mismo pedido tras el denegado: se registra.
    await http()
      .post('/webhooks/redsys/platform')
      .send(signed(order, { Ds_Response: '0000', Ds_Amount: amount }))
      .expect(200);
    row = await admin.platformRedsysOrder.findUniqueOrThrow({ where: { order } });
    expect(row.status).toBe('paid');
    expect(row.paymentId).toBeTruthy();
    // Un plan anual que paga meses con tarjeta pasa a mensual.
    const sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.billingCycle).toBe('monthly');
  });

  it('de baja no puede pagar; con la baja programada, pagar la anula y avisa', async () => {
    await configure();
    const gone = await registerVerifiedUser(app, 'rsfgone');
    await admin.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
    const opts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${gone.accessToken}` });
    expect(opts.status).toBe(200);
    expect(opts.body).toMatchObject({ available: false, reason: 'cancelled' });
    // Pagar: 400 (o 403 si la cuenta de baja queda en solo lectura).
    const pay = await redirect(gone.accessToken);
    expect([400, 403]).toContain(pay.status);

    const leaving = await registerVerifiedUser(app, 'rsfleaving');
    await admin.tenant.update({
      where: { id: leaving.tenantId },
      data: { cancelScheduledAt: new Date(Date.now() + 5 * DAY), cancelScheduledReason: 'other' },
    });
    const res = await redirect(leaving.accessToken);
    const order = decodeMerchantParameters(res.body.merchantParameters).DS_MERCHANT_ORDER as string;
    await http()
      .post('/webhooks/redsys/platform')
      .send(signed(order, { Ds_Response: '0000' }))
      .expect(200);
    const t = await admin.tenant.findUniqueOrThrow({ where: { id: leaving.tenantId } });
    expect(t.cancelScheduledAt).toBeNull();
    expect(
      await admin.superAdminNotification.count({
        where: { type: 'saas_cancel.voided_by_payment', link: { contains: leaving.tenantId } },
      }),
    ).toBe(1);
  });

  it('con el TPV apagado la tarjeta se ve, no se cobra y se avisa', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfpaused');
    await payAndSaveCard(owner.accessToken, 'stub-ok-paused');
    await configure({ cardOnFileEnabled: false });
    const opts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    expect(opts.body).toMatchObject({ autoCharge: false, autoChargePaused: true });
    expect(opts.body.savedCard).toBeTruthy();
    const settings = await http().get('/admin/platform-redsys/settings').set(asAdmin());
    expect(settings.body.autoChargeTenants).toBeGreaterThanOrEqual(1);
    await makeDue(owner.tenantId);
    await admin.$executeRaw`DELETE FROM security_alert_states WHERE kind = 'platform_redsys_paused'`;
    const run = await service.runAutoCharges();
    expect(run.charged).toBe(0);
    expect(
      await admin.superAdminNotification.count({
        where: { type: 'platform_redsys.auto_charge_paused' },
      }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('guardar la tarjeta cobra ya los extras del periodo; devolución de un pago con tarjeta', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfaddons');
    const addon = await admin.subscriptionAddon.create({
      data: { slug: `e2e-rsf-${Date.now()}`, name: 'Extra e2e', priceMonthly: 15 },
    });
    await admin.tenantSubscriptionAddon.create({
      data: {
        tenantId: owner.tenantId,
        addonId: addon.id,
        priceMonthly: 15,
        // Contratado en la prueba: su primer cobro lo pone el pago del plan (un
        // extra ya pagado a mano por adelantado no entra hasta su fecha).
        nextChargeAt: null,
      },
    });
    const opts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const plain = opts.body.monthOptions[0].amount as number;
    const withCard = opts.body.monthOptionsWithCard[0].amount as number;
    expect(withCard).toBeGreaterThan(plain);

    const res = await redirect(owner.accessToken, { payMethod: 'card', saveCard: true });
    const params = decodeMerchantParameters(res.body.merchantParameters);
    expect(Number(params.DS_MERCHANT_AMOUNT)).toBe(Math.round(withCard * 100));
    const order = params.DS_MERCHANT_ORDER as string;
    await http()
      .post('/webhooks/redsys/platform')
      .send(
        signed(order, {
          Ds_Response: '0000',
          Ds_Merchant_Identifier: 'stub-ok-addons',
          Ds_Card_Number: '454881******0003',
        }),
      )
      .expect(200);
    const sub = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.billingMode).toBe('redsys');

    // Devolución total registrada desde el panel: el periodo vuelve atrás.
    const payment = await admin.tenantSubscriptionPayment.findFirstOrThrow({
      where: { tenantId: owner.tenantId, description: { contains: order } },
    });
    const before = sub.currentPeriodEnd.getTime();
    const refund = await http()
      .post(`/admin/platform-redsys/tenants/${owner.tenantId}/payments/${payment.id}/refund`)
      .set(asAdmin())
      .send({ reason: 'Devolución pedida por el cliente' });
    expect(refund.status).toBe(200);
    expect(refund.body).toMatchObject({ status: 'refunded', refundable: false });
    const after = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(after.currentPeriodEnd.getTime()).toBeLessThan(before);
    await http()
      .post(`/admin/platform-redsys/tenants/${owner.tenantId}/payments/${payment.id}/refund`)
      .set(asAdmin())
      .send({ reason: 'Otra vez' })
      .expect(400);
  });

  it('cupón de cuotas limitadas: cada opción dice lo que cobra; cupón del 100 % sin cobro', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsfcoupon');
    const coupon = await admin.platformCoupon.create({
      data: {
        code: `E2ERSF${Date.now()}`,
        discountType: 'percentage',
        discountValue: 20,
        durationMonths: 2,
      },
    });
    await admin.platformCouponRedemption.create({
      data: { couponId: coupon.id, tenantId: owner.tenantId, source: 'manual' },
    });
    const opts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const one = opts.body.monthOptions[0].amount as number;
    const three = opts.body.monthOptions[2].amount as number;
    // Le queda una cuota con descuento: tres meses no son tres veces la primera.
    expect(three).toBeGreaterThan(one * 3);
    const res = await redirect(owner.accessToken, { payMethod: 'card', months: 3 });
    expect(Number(decodeMerchantParameters(res.body.merchantParameters).DS_MERCHANT_AMOUNT)).toBe(
      Math.round(three * 100),
    );

    const free = await registerVerifiedUser(app, 'rsffree');
    const full = await admin.platformCoupon.create({
      data: {
        code: `E2ERSF100${Date.now()}`,
        discountType: 'percentage',
        discountValue: 100,
        durationMonths: 3,
      },
    });
    await admin.platformCouponRedemption.create({
      data: { couponId: full.id, tenantId: free.tenantId, source: 'manual' },
    });
    const before = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: free.tenantId },
    });
    const paid = await redirect(free.accessToken, { payMethod: 'card' });
    expect(paid.status).toBe(200);
    expect(paid.body.paidWithoutCharge).toBe(true);
    const after = await admin.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: free.tenantId },
    });
    expect(after.currentPeriodEnd.getTime()).toBeGreaterThan(before.currentPeriodEnd.getTime());
    // Doble clic: una sola cuota.
    await redirect(free.accessToken, { payMethod: 'card' });
    expect(
      await admin.tenantSubscriptionPayment.count({
        where: { tenantId: free.tenantId, provider: 'redsys' },
      }),
    ).toBe(1);
  });
});
