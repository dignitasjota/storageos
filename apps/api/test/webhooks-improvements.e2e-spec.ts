/**
 * Mejoras de los webhooks: pausa automática y reactivación, «Reintentar todos
 * los fallidos», reparto justo de la cola, salud por negocio en el panel del
 * super admin y plazo de limpieza editable.
 */
import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';
import nock from 'nock';
import request from 'supertest';

import { WebhooksService } from '../src/modules/integrations/webhooks.service';
import { QUEUE_WEBHOOKS } from '../src/modules/queues/queues.module';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTenantsById } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const HOST = 'https://hook-plus.example.test';
const HOUR = 60 * 60 * 1000;

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('waitFor timeout');
}

describe('Webhooks: mejoras (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let adminToken: string;
  let supportToken: string;
  const tenantIds: string[] = [];

  async function adminLogin(prefix: string, role?: 'support'): Promise<string> {
    const admin = await seedSuperAdmin(prefix);
    if (role) await prisma.superAdmin.update({ where: { id: admin.id }, data: { role } });
    const login = await request(app.getHttpServer())
      .post('/v1/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    return login.body.accessToken as string;
  }

  beforeAll(async () => {
    app = await createTestApp();
    prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    nock.disableNetConnect();
    nock.enableNetConnect((host) => /127\.0\.0\.1|localhost|::1/.test(host));
    adminToken = await adminLogin('wh-plus');
    supportToken = await adminLogin('wh-plus-support', 'support');
  }, 60_000);

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await prisma.platformWebhookSettings.deleteMany({});
    // Quedan reintentos programados a horas vista.
    await queue().obliterate({ force: true });
    await app.close();
    await prisma.$disconnect();
    await cleanupTenantsById(tenantIds);
    await cleanupSuperAdmins();
  });

  afterEach(() => nock.cleanAll());

  const http = () => request(app.getHttpServer());
  const service = () => app.get(WebhooksService);
  const queue = () => app.get<Queue>(getQueueToken(QUEUE_WEBHOOKS));
  const asOwner = (o: VerifiedUser) => ({ Authorization: `Bearer ${o.accessToken}` });
  const asAdmin = (token = adminToken) => ({ Authorization: `Bearer ${token}` });

  async function newOwner(prefix: string): Promise<VerifiedUser> {
    const owner = await registerVerifiedUser(app, prefix);
    tenantIds.push(owner.tenantId);
    return owner;
  }

  async function newWebhook(owner: VerifiedUser, path: string) {
    const res = await http()
      .post('/settings/webhooks')
      .set(asOwner(owner))
      .send({ name: path, url: `${HOST}/${path}`, events: ['lead.created'] });
    expect(res.status).toBe(201);
    return res.body as { id: string };
  }

  const hookRow = (id: string) => prisma.webhook.findUniqueOrThrow({ where: { id } });
  const deliveries = (webhookId: string) =>
    prisma.webhookDelivery.findMany({ where: { webhookId }, orderBy: { createdAt: 'asc' } });
  const listed = async (owner: VerifiedUser, id: string) => {
    const res = await http().get('/settings/webhooks').set(asOwner(owner));
    return (res.body as { id: string; pausedAt: string | null; failedDeliveries: number }[]).find(
      (w) => w.id === id,
    )!;
  };

  it('un fallo suelto no pausa: programa el reintento y una entrega buena lo olvida', async () => {
    const owner = await newOwner('whp-one');
    const hook = await newWebhook(owner, 'one');
    nock(HOST).post('/one').reply(500, 'caído');
    await service().dispatch(owner.tenantId, 'lead.created', { n: 1 });
    await waitFor(async () => (await hookRow(hook.id)).failingSince !== null);

    const [first] = await deliveries(hook.id);
    expect(first).toMatchObject({ status: 'pending', attempts: 1 });
    // El siguiente intento, dentro de un minuto.
    expect(first!.scheduledFor.getTime() - Date.now()).toBeGreaterThan(30_000);
    expect((await hookRow(hook.id)).pausedAt).toBeNull();

    nock(HOST).post('/one').reply(200, 'ok');
    await service().dispatch(owner.tenantId, 'lead.created', { n: 2 });
    await waitFor(async () => (await hookRow(hook.id)).failingSince === null);
    expect((await hookRow(hook.id)).consecutiveFailures).toBe(0);
  }, 40_000);

  it('el que lleva un día fallando se pausa, avisa, y vuelve tras una prueba buena', async () => {
    const owner = await newOwner('whp-pause');
    const hook = await newWebhook(owner, 'pause');
    await prisma.webhook.update({
      where: { id: hook.id },
      data: { failingSince: new Date(Date.now() - 24 * HOUR), consecutiveFailures: 6 },
    });
    nock(HOST).post('/pause').reply(500, 'caído');
    await service().dispatch(owner.tenantId, 'lead.created', { n: 1 });
    await waitFor(async () => (await hookRow(hook.id)).pausedAt !== null);
    await waitFor(
      async () =>
        (await prisma.notification.count({
          where: { tenantId: owner.tenantId, type: 'webhook.paused' },
        })) === 1,
    );
    expect(
      await prisma.auditLog.count({
        where: { tenantId: owner.tenantId, action: 'integration.webhook_paused' },
      }),
    ).toBe(1);

    // En pausa no se llama a nadie, pero el aviso queda guardado.
    const scope = nock(HOST).post('/pause').reply(200, 'ok');
    await service().dispatch(owner.tenantId, 'lead.created', { n: 2 });
    const held = (await deliveries(hook.id)).at(-1)!;
    expect(held.status).toBe('failed');
    expect(held.errorMessage).toContain('en pausa');
    expect(scope.isDone()).toBe(false);
    nock.cleanAll();

    const retryAll = await http()
      .post(`/settings/webhooks/${hook.id}/deliveries/retry-failed`)
      .set(asOwner(owner));
    expect(retryAll.status).toBe(400);
    expect(retryAll.body.code).toBe('webhook_paused');
    const retryOne = await http()
      .post(`/settings/webhooks/${hook.id}/deliveries/${held.id}/retry`)
      .set(asOwner(owner));
    expect(retryOne.body.code).toBe('webhook_paused');

    // Una prueba que falla: un solo intento y sigue en pausa.
    nock(HOST).post('/pause').reply(500, 'aún no');
    const bad = await http()
      .post(`/settings/webhooks/${hook.id}/test`)
      .set(asOwner(owner))
      .send({});
    expect(bad.status).toBe(200);
    await waitFor(
      async () =>
        (await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: bad.body.deliveryId } }))
          .status === 'failed',
    );
    expect((await hookRow(hook.id)).pausedAt).not.toBeNull();

    nock(HOST).post('/pause').reply(200, 'ok');
    await http().post(`/settings/webhooks/${hook.id}/test`).set(asOwner(owner)).send({});
    await waitFor(async () => (await hookRow(hook.id)).pausedAt === null);
    expect((await hookRow(hook.id)).consecutiveFailures).toBe(0);
  }, 60_000);

  it('«Reintentar todos los fallidos» relanza los reales una sola vez', async () => {
    const owner = await newOwner('whp-retry');
    const other = await newOwner('whp-retry-other');
    const hook = await newWebhook(owner, 'retry');
    const add = (payload: object, status = 'failed') =>
      prisma.webhookDelivery.create({
        data: {
          tenantId: owner.tenantId,
          webhookId: hook.id,
          eventType: 'lead.created',
          payload,
          signature: 't=1,v1=x',
          status,
          scheduledFor: new Date(),
        },
      });
    const real = [await add({ n: 1 }), await add({ n: 2 }), await add({ n: 3 })];
    const test = await add({ test: true });
    const erased = await add({});
    expect((await listed(owner, hook.id)).failedDeliveries).toBe(3);

    const foreign = await http()
      .post(`/settings/webhooks/${hook.id}/deliveries/retry-failed`)
      .set(asOwner(other));
    expect(foreign.status).toBe(404);

    nock(HOST).post('/retry').times(3).reply(200, 'ok');
    const url = `/settings/webhooks/${hook.id}/deliveries/retry-failed`;
    const [a, b] = await Promise.all([
      http().post(url).set(asOwner(owner)),
      http().post(url).set(asOwner(owner)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.queued + b.body.queued).toBe(3);

    await waitFor(
      async () =>
        (await prisma.webhookDelivery.count({
          where: { id: { in: real.map((d) => d.id) }, status: 'success' },
        })) === 3,
    );
    for (const d of [test, erased]) {
      expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: d.id } })).status).toBe(
        'failed',
      );
    }
  }, 40_000);

  it('una avalancha de un negocio no se pone delante de los demás', async () => {
    const busy = await newOwner('whp-busy');
    const quiet = await newOwner('whp-quiet');
    await newWebhook(busy, 'busy');
    await newWebhook(quiet, 'quiet');
    await queue().pause();
    try {
      await queue().drain(true);
      for (let n = 0; n < 8; n += 1) {
        await service().dispatch(busy.tenantId, 'lead.created', { n });
      }
      await service().dispatch(quiet.tenantId, 'lead.created', { n: 0 });
      const order = (await queue().getPrioritized(0, 20)).map(
        (j) => (j.data as { tenantId: string }).tenantId,
      );
      expect(order).toHaveLength(9);
      // El del negocio tranquilo sale segundo, no noveno.
      expect(order.indexOf(quiet.tenantId)).toBeLessThanOrEqual(1);
    } finally {
      await queue().drain(true);
      await queue().resume();
    }
  }, 30_000);

  it('el panel enseña la salud por negocio y por webhook, sin la dirección completa', async () => {
    const owner = await newOwner('whp-health');
    const broken = await newWebhook(owner, 'token-secreto');
    const good = await newWebhook(owner, 'bien');
    const add = (webhookId: string, status: string, at = new Date()) =>
      prisma.webhookDelivery.create({
        data: {
          tenantId: owner.tenantId,
          webhookId,
          eventType: 'lead.created',
          payload: { n: 1 },
          signature: 't=1,v1=x',
          status,
          errorMessage: status === 'failed' ? 'HTTP 500: no' : null,
          scheduledFor: at,
          createdAt: at,
        },
      });
    await add(broken.id, 'failed');
    await add(good.id, 'success');
    await add(good.id, 'pending', new Date(Date.now() - 3 * HOUR));
    await prisma.webhook.update({ where: { id: broken.id }, data: { pausedAt: new Date() } });

    const res = await http().get('/v1/admin/webhooks/health').set(asAdmin(supportToken));
    expect(res.status).toBe(200);
    const mine = res.body.tenants.find((t: { tenantId: string }) => t.tenantId === owner.tenantId);
    expect(mine.state).toBe('paused');
    expect(mine.webhooks[0]).toMatchObject({
      webhookId: broken.id,
      state: 'paused',
      host: 'hook-plus.example.test',
      failed7d: 1,
      lastError: 'HTTP 500: no',
    });
    expect(mine.webhooks[1]).toMatchObject({
      webhookId: good.id,
      state: 'stuck',
      delivered7d: 1,
      pending: 1,
      stuck: 1,
    });
    expect(JSON.stringify(res.body)).not.toContain('token-secreto/');
    expect(JSON.stringify(res.body)).not.toContain(`${HOST}/`);

    expect((await http().get('/v1/admin/webhooks/health').set(asOwner(owner))).status).toBe(401);
  }, 30_000);

  it('el plazo de limpieza se cambia desde el panel y se ve lo que ocupa', async () => {
    const owner = await newOwner('whp-keep');
    const hook = await newWebhook(owner, 'keep');
    const put = (retentionDays: unknown, token = adminToken) =>
      http()
        .put('/v1/admin/webhooks-cleanup/retention')
        .set(asAdmin(token))
        .send({ retentionDays });
    expect((await put(45, supportToken)).status).toBe(403);
    expect((await put(3)).status).toBe(400);
    const saved = await put(45);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ retentionDays: 45, customDays: 45 });

    const stats = await http().get('/v1/admin/webhooks-cleanup/stats').set(asAdmin());
    expect(stats.body).toMatchObject({ retentionDays: 45, olderThanDays: 45 });
    const tenantView = await http()
      .get(`/settings/webhooks/${hook.id}/deliveries`)
      .set(asOwner(owner));
    expect(tenantView.body.retentionDays).toBe(45);

    await prisma.processedStripeEvent.create({
      data: { id: `evt_plus_${Date.now()}`, eventType: 'x', completedAt: new Date() },
    });
    const storage = await http()
      .get('/v1/admin/webhooks-cleanup/storage')
      .set(asAdmin(supportToken));
    expect(storage.status).toBe(200);
    expect(storage.body.tableBytes).toBeGreaterThan(0);
    expect(Array.isArray(storage.body.topTenants)).toBe(true);
    const stripe = storage.body.incoming.find((i: { provider: string }) => i.provider === 'stripe');
    expect(stripe.last24h).toBeGreaterThanOrEqual(1);

    expect(
      await prisma.superAdminAuditLog.count({
        where: { action: 'admin.webhooks_cleanup.retention_updated' },
      }),
    ).toBeGreaterThanOrEqual(1);
    expect((await put(null)).body.customDays).toBeNull();
  }, 30_000);
});
