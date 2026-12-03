import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformRedsysCardNoticesService } from '../src/modules/billing-saas/platform-redsys/platform-redsys-card-notices.service';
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
const ADMIN_EMAIL = 'platform-redsys-mejoras@e2e.local';
const SUPPORT_EMAIL = 'platform-redsys-mejoras-support@e2e.local';
const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';
/** Clave con el formato de Redsys que el TPV simulado rechaza (firma). */
const BAD_KEY = 'invalidAAAAAAAAAAAAAAAAAAAAAAAAA';
const DAY = 86_400_000;

/** Mejoras del TPV Redsys de la plataforma (2026-12-03). */
describe('TPV Redsys de la plataforma: mejoras (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let adminToken: string;
  let supportToken: string;
  let service: PlatformRedsysService;
  let notices: PlatformRedsysCardNoticesService;
  const http = () => request(app.getHttpServer());
  const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });
  const asSupport = () => ({ Authorization: `Bearer ${supportToken}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await admin.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin TPV', role: 'superadmin' },
    });
    await admin.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte TPV', role: 'support' },
    });
    await admin.platformRedsysSettings.deleteMany({});
    app = await createTestApp();
    service = app.get(PlatformRedsysService);
    notices = app.get(PlatformRedsysCardNoticesService);
    adminToken = (
      await http().post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken;
    supportToken = (
      await http()
        .post('/admin/auth/login')
        .send({ email: SUPPORT_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken;
  });

  afterAll(async () => {
    await admin.platformRedsysSettings.deleteMany({});
    await app.close();
    await admin.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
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
    return res.body;
  }

  function signed(order: string, fields: Record<string, string>) {
    const mp = encodeMerchantParameters({ Ds_Order: order, ...fields });
    return { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, order, TEST_KEY) };
  }

  async function payAndSaveCard(token: string, identifier: string, expiry = '2912') {
    const res = await http()
      .post('/settings/saas-billing/redsys/redirect')
      .set({ Authorization: `Bearer ${token}` })
      .send({ payMethod: 'card', saveCard: true });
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
          Ds_ExpiryDate: expiry,
          Ds_Card_Brand: '1',
        }),
      )
      .expect(200);
    return order;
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

  it('«Probar TPV» con lo guardado o lo escrito, sin salir a Redsys', async () => {
    // Sin nada guardado ni escrito: falta la clave.
    await http().post('/admin/platform-redsys/test').set(asAdmin()).send({}).expect(400);
    await configure();
    const ok = await http().post('/admin/platform-redsys/test').set(asAdmin()).send({});
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, status: 'ok', code: 'SIS0054' });

    const badKey = await http()
      .post('/admin/platform-redsys/test')
      .set(asAdmin())
      .send({ secretKey: BAD_KEY });
    expect(badKey.body).toMatchObject({ ok: false, status: 'bad_key' });

    const badMerchant = await http()
      .post('/admin/platform-redsys/test')
      .set(asAdmin())
      .send({ merchantCode: '000000000' });
    expect(badMerchant.body).toMatchObject({ ok: false, status: 'bad_merchant' });

    const malformed = await http()
      .post('/admin/platform-redsys/test')
      .set(asAdmin())
      .send({ secretKey: 'corta' });
    expect(malformed.body).toMatchObject({ ok: false, status: 'bad_key', code: null });

    // Lo probado no se guarda.
    const settings = await http().get('/admin/platform-redsys/settings').set(asAdmin());
    expect(settings.body.merchantCode).toBe('999008881');

    // El soporte ve la pantalla pero no prueba (ni guarda).
    await http().post('/admin/platform-redsys/test').set(asSupport()).send({}).expect(403);
    await http().get('/admin/platform-redsys/activity').set(asSupport()).expect(200);

    const log = await admin.superAdminAuditLog.findFirst({
      where: { action: 'admin.platform_redsys.tested' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(JSON.stringify(log?.changes)).not.toContain(BAD_KEY);
  });

  it('actividad: tenants en cobro automático, pedidos con filtros, rechazos y último aviso', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsmactiv');
    const firstOrder = await payAndSaveCard(owner.accessToken, 'stub-decline-card');

    // El aviso del banco queda anotado.
    let activity = await http().get('/admin/platform-redsys/activity').set(asAdmin());
    expect(activity.status).toBe(200);
    expect(activity.body.lastNotification).toMatchObject({
      order: firstOrder,
      result: 'approved',
      tenantId: owner.tenantId,
    });
    let row = activity.body.autoChargeTenants.find(
      (t: { tenantId: string }) => t.tenantId === owner.tenantId,
    );
    expect(row).toMatchObject({
      state: 'scheduled',
      card: { last4: '0003', expMonth: 12, expYear: 2029, expiry: 'ok' },
    });
    expect(row.nextChargeAt).toBeTruthy();
    expect(row.amount).toBeGreaterThan(0);

    // La lista de los que se cobran solos vale para avisar antes de guardar.
    const settings = await http().get('/admin/platform-redsys/settings').set(asAdmin());
    expect(
      settings.body.autoChargeTenantList.some((t: { id: string }) => t.id === owner.tenantId),
    ).toBe(true);

    // Rechazo del banco: reintento con su fecha y motivo en palabras.
    await makeDue(owner.tenantId);
    await service.runAutoCharges();
    activity = await http().get('/admin/platform-redsys/activity').set(asAdmin());
    row = activity.body.autoChargeTenants.find(
      (t: { tenantId: string }) => t.tenantId === owner.tenantId,
    );
    expect(row.state).toBe('retrying');
    expect(row.failedAttempts).toBe(1);
    expect(new Date(row.nextChargeAt).getTime()).toBeGreaterThan(Date.now() + DAY);
    expect(row.lastResult).toMatchObject({ status: 'failed' });
    expect(row.lastResult.outcome).toBeTruthy();
    expect(activity.body.summary.failedCount).toBeGreaterThanOrEqual(1);
    expect(activity.body.rejections.length).toBeGreaterThanOrEqual(1);

    // Pedidos con filtros y por páginas.
    const failed = await http()
      .get('/admin/platform-redsys/orders?status=failed&kind=auto')
      .query({ tenantId: owner.tenantId })
      .set(asAdmin());
    expect(failed.status).toBe(200);
    expect(failed.body.items).toHaveLength(1);
    expect(failed.body.items[0]).toMatchObject({ kind: 'auto', status: 'failed' });
    const page1 = await http()
      .get('/admin/platform-redsys/orders')
      .query({ tenantId: owner.tenantId, limit: 1 })
      .set(asAdmin());
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.nextCursor).toBeTruthy();
    const page2 = await http()
      .get('/admin/platform-redsys/orders')
      .query({ tenantId: owner.tenantId, limit: 1, cursor: page1.body.nextCursor })
      .set(asAdmin());
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].order).not.toBe(page1.body.items[0].order);
    const bySearch = await http()
      .get('/admin/platform-redsys/orders')
      .query({ search: firstOrder })
      .set(asAdmin());
    expect(bySearch.body.items.map((o: { order: string }) => o.order)).toEqual([firstOrder]);
    await http().get('/admin/platform-redsys/orders?status=otro').set(asAdmin()).expect(400);
    await http().get('/admin/platform-redsys/orders?cursor=roto').set(asAdmin()).expect(400);
  });

  it('al primer rechazo de la cuota el tenant recibe el aviso una sola vez', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsmfirst');
    await payAndSaveCard(owner.accessToken, 'stub-decline-other');
    await makeDue(owner.tenantId);
    await service.runAutoCharges();
    const count = () =>
      admin.platformRedsysCardNotice.findMany({
        where: { tenantId: owner.tenantId, kind: 'charge_failed' },
      });
    let rows = await count();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.recipients).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.detail).toMatch(/reintento el \d{2}\/\d{2}\/\d{4}/);

    // El segundo rechazo de la misma cuota ya no avisa al tenant.
    const [first] = await autoOrders(owner.tenantId);
    await admin.platformRedsysOrder.update({
      where: { order: first!.order },
      data: { createdAt: new Date(Date.now() - 3 * DAY) },
    });
    await service.runAutoCharges();
    expect(await autoOrders(owner.tenantId)).toHaveLength(2);
    rows = await count();
    expect(rows).toHaveLength(1);

    // La pantalla de Recordatorios de impago los lista.
    const list = await http().get('/admin/platform-redsys/card-notices').set(asAdmin());
    expect(list.body.enabled).toBe(true);
    expect(
      list.body.recent.some(
        (n: { tenantId: string; kind: string }) =>
          n.tenantId === owner.tenantId && n.kind === 'charge_failed',
      ),
    ).toBe(true);
  });

  it('con los avisos apagados no se avisa al tenant', async () => {
    await configure();
    await http()
      .put('/admin/platform-redsys/card-notices')
      .set(asSupport())
      .send({ enabled: false })
      .expect(403);
    const off = await http()
      .put('/admin/platform-redsys/card-notices')
      .set(asAdmin())
      .send({ enabled: false });
    expect(off.body.enabled).toBe(false);
    const owner = await registerVerifiedUser(app, 'rsmoff');
    await payAndSaveCard(owner.accessToken, 'stub-decline-off');
    await makeDue(owner.tenantId);
    await service.runAutoCharges();
    expect(
      await admin.platformRedsysCardNotice.count({ where: { tenantId: owner.tenantId } }),
    ).toBe(0);
    // Guardar los ajustes del TPV no toca el interruptor.
    await configure();
    expect(
      (await http().get('/admin/platform-redsys/card-notices').set(asAdmin())).body.enabled,
    ).toBe(false);
    await http()
      .put('/admin/platform-redsys/card-notices')
      .set(asAdmin())
      .send({ enabled: true })
      .expect(200);
  });

  it('caducidad de la tarjeta: aviso 30 días antes y al caducar, una vez por tarjeta y hito', async () => {
    await configure();
    const owner = await registerVerifiedUser(app, 'rsmexpiry');
    await payAndSaveCard(owner.accessToken, 'stub-ok-expiry');
    // La tarjeta caduca este mes (en hora de España).
    const now = new Date();
    const madrid = now.toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' });
    const [y, m] = madrid.split('-').map(Number) as [number, number];
    await admin.platformRedsysCard.update({
      where: { tenantId: owner.tenantId },
      data: { expMonth: m, expYear: y },
    });
    const opts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    expect(opts.body.savedCard).toMatchObject({ expiry: 'soon' });
    expect(opts.body.savedCard.expiresOn).toMatch(
      new RegExp(`^${y}-${String(m).padStart(2, '0')}`),
    );

    const run1 = await http().post('/admin/platform-redsys/card-notices/run').set(asAdmin());
    expect(run1.status).toBe(200);
    expect(run1.body.expiring).toBeGreaterThanOrEqual(1);
    await notices.runExpiryNotices();
    expect(
      await admin.platformRedsysCardNotice.count({
        where: { tenantId: owner.tenantId, kind: 'card_expiring' },
      }),
    ).toBe(1);

    // Caducada: otro hito.
    const prevMonth = m === 1 ? 12 : m - 1;
    const prevYear = m === 1 ? y - 1 : y;
    await admin.platformRedsysCard.update({
      where: { tenantId: owner.tenantId },
      data: { expMonth: prevMonth, expYear: prevYear },
    });
    await notices.runExpiryNotices();
    await notices.runExpiryNotices();
    expect(
      await admin.platformRedsysCardNotice.count({
        where: { tenantId: owner.tenantId, kind: 'card_expired' },
      }),
    ).toBe(1);
    const expiredOpts = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    expect(expiredOpts.body.savedCard.expiry).toBe('expired');

    // Una tarjeta nueva (otra caducidad) se vuelve a avisar en su momento.
    await admin.platformRedsysCard.update({
      where: { tenantId: owner.tenantId },
      data: { expMonth: m, expYear: y, last4: '9999' },
    });
    await notices.runExpiryNotices();
    expect(
      await admin.platformRedsysCardNotice.count({
        where: { tenantId: owner.tenantId, kind: 'card_expiring' },
      }),
    ).toBe(2);
  });
});
