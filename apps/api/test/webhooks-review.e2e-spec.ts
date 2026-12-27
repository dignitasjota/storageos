/**
 * Revisión de los webhooks salientes y su limpieza: envíos atascados, borrado de
 * datos personales, limpieza (permisos, registro y fallos), «Hoy» y los avisos
 * entrantes de las pasarelas que se quedan a medias.
 */
import { createHmac } from 'node:crypto';

import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';
import nock from 'nock';
import request from 'supertest';

import { WebhooksCleanupService } from '../src/modules/integrations/webhooks-cleanup.service';
import { WebhooksService } from '../src/modules/integrations/webhooks.service';
import { GoCardlessEventsService } from '../src/modules/payments/gocardless/gocardless-events.service';
import { StripeEventsService } from '../src/modules/payments/stripe-events.service';
import { JOB_WEBHOOK_DELIVER, QUEUE_WEBHOOKS } from '../src/modules/queues/queues.module';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTenantsById } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const HOST = 'https://hook-review.example.test';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('waitFor timeout');
}

describe('Webhooks: revisión (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let adminToken: string;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    nock.disableNetConnect();
    nock.enableNetConnect((host) => /127\.0\.0\.1|localhost|::1/.test(host));
    const admin = await seedSuperAdmin('wh-review');
    const login = await request(app.getHttpServer())
      .post('/v1/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminToken = login.body.accessToken as string;
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await app.close();
    await prisma.$disconnect();
    await cleanupTenantsById(tenantIds);
    await cleanupSuperAdmins();
  });

  afterEach(() => {
    nock.cleanAll();
    jest.restoreAllMocks();
  });

  const http = () => request(app.getHttpServer());
  const service = () => app.get(WebhooksService);
  const queue = () => app.get<Queue>(getQueueToken(QUEUE_WEBHOOKS));
  const asOwner = (o: VerifiedUser) => ({ Authorization: `Bearer ${o.accessToken}` });
  const asAdmin = () => ({ Authorization: `Bearer ${adminToken}` });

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
    return res.body as { id: string; secret: string };
  }

  function delivery(
    tenantId: string,
    webhookId: string,
    over: { status?: string; at?: Date; payload?: object; errorMessage?: string } = {},
  ) {
    const at = over.at ?? new Date();
    return prisma.webhookDelivery.create({
      data: {
        tenantId,
        webhookId,
        eventType: 'lead.created',
        payload: over.payload ?? { n: 1 },
        signature: 't=1,v1=x',
        status: over.status ?? 'success',
        errorMessage: over.errorMessage ?? null,
        scheduledFor: at,
        createdAt: at,
      },
    });
  }

  const row = (id: string) => prisma.webhookDelivery.findUniqueOrThrow({ where: { id } });

  it('un envío atascado se vuelve a enviar; si lleva más de un día, queda fallido', async () => {
    const owner = await newOwner('whr-stuck');
    const hook = await newWebhook(owner, 'stuck');
    nock(HOST).post('/stuck').reply(200, 'ok');
    const recent = await delivery(owner.tenantId, hook.id, {
      status: 'pending',
      at: new Date(Date.now() - 2 * HOUR),
    });
    const old = await delivery(owner.tenantId, hook.id, {
      status: 'pending',
      at: new Date(Date.now() - 3 * DAY),
    });
    // Este tiene su trabajo esperando en la cola: no se toca.
    const waiting = await delivery(owner.tenantId, hook.id, {
      status: 'pending',
      at: new Date(Date.now() - 2 * HOUR),
    });
    const job = await queue().add(
      JOB_WEBHOOK_DELIVER,
      { deliveryId: waiting.id, tenantId: owner.tenantId },
      { delay: HOUR },
    );

    await service().requeueStuck();

    await waitFor(async () => (await row(recent.id)).status === 'success');
    expect((await row(old.id)).status).toBe('failed');
    expect((await row(waiting.id)).status).toBe('pending');
    expect((await row(waiting.id)).scheduledFor.getTime()).toBe(waiting.scheduledFor.getTime());
    await job.remove();
  }, 30_000);

  it('si la cola falla al reintentar, el envío sigue fallido y se puede pedir otra vez', async () => {
    const owner = await newOwner('whr-queue');
    const hook = await newWebhook(owner, 'queue');
    const failed = await delivery(owner.tenantId, hook.id, { status: 'failed' });
    const add = jest.spyOn(queue(), 'add').mockRejectedValueOnce(new Error('redis caído'));
    const res = await http()
      .post(`/settings/webhooks/${hook.id}/deliveries/${failed.id}/retry`)
      .set(asOwner(owner));
    expect(res.status).toBe(503);
    expect((await row(failed.id)).status).toBe('failed');
    // Siete intentos, repartidos en un día.
    expect(add.mock.calls[0]![2]).toMatchObject({ attempts: 7, backoff: { type: 'custom' } });
  });

  it('un webhook roto no deja sin aviso a los demás, y un negocio de baja no envía nada', async () => {
    const owner = await newOwner('whr-each');
    const broken = await newWebhook(owner, 'broken');
    const good = await newWebhook(owner, 'good');
    await prisma.webhook.update({ where: { id: broken.id }, data: { secret: 'ilegible' } });
    nock(HOST).post('/good').reply(200, 'ok');
    await service().dispatch(owner.tenantId, 'lead.created', { n: 1 });
    await waitFor(
      async () =>
        (await prisma.webhookDelivery.count({
          where: { webhookId: good.id, status: 'success' },
        })) === 1,
    );

    await prisma.tenant.update({ where: { id: owner.tenantId }, data: { status: 'cancelled' } });
    await service().dispatch(owner.tenantId, 'lead.created', { n: 2 });
    expect(await prisma.webhookDelivery.count({ where: { webhookId: good.id } })).toBe(1);
  }, 20_000);

  it('al renovar el secreto, el anterior firma una cabecera aparte', async () => {
    const owner = await newOwner('whr-rotate');
    const hook = await newWebhook(owner, 'rotate');
    const rotated = await http()
      .post(`/settings/webhooks/${hook.id}/rotate-secret`)
      .set(asOwner(owner));
    let headers: Record<string, unknown> = {};
    let body = '';
    nock(HOST)
      .post('/rotate')
      .reply(function (_uri, sent) {
        headers = this.req.headers;
        body = typeof sent === 'string' ? sent : JSON.stringify(sent);
        return [200, 'ok'];
      });
    await service().dispatch(owner.tenantId, 'lead.created', { n: 1 });
    await waitFor(async () => body !== '');
    const check = (header: unknown, secret: string) => {
      const [, t, v1] = String(header).match(/^t=(\d+),v1=([0-9a-f]+)$/) ?? [];
      expect(v1).toBe(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
    };
    check(headers['x-storageos-signature'], rotated.body.secret);
    check(headers['x-storageos-signature-previous'], hook.secret);
  }, 20_000);

  it('solo https para direcciones nuevas, máximo de webhooks y página no válida', async () => {
    const owner = await newOwner('whr-valid');
    const plain = await http()
      .post('/settings/webhooks')
      .set(asOwner(owner))
      .send({ name: 'x', url: 'http://hook.example.test/x', events: ['lead.created'] });
    expect(plain.status).toBe(400);
    expect(plain.body.code).toBe('webhook_url_insecure');

    const hook = await newWebhook(owner, 'valid');
    // Uno antiguo en http se puede seguir editando sin cambiar la dirección.
    await prisma.webhook.update({
      where: { id: hook.id },
      data: { url: 'http://hook.example.test/old' },
    });
    const edit = await http()
      .patch(`/settings/webhooks/${hook.id}`)
      .set(asOwner(owner))
      .send({ name: 'Otro nombre', url: 'http://hook.example.test/old' });
    expect(edit.status).toBe(200);

    const cursor = await http()
      .get(`/settings/webhooks/${hook.id}/deliveries?cursor=nada`)
      .set(asOwner(owner));
    expect(cursor.status).toBe(400);
    const list = await http().get(`/settings/webhooks/${hook.id}/deliveries`).set(asOwner(owner));
    expect(list.body.retentionDays).toBeGreaterThanOrEqual(7);

    await prisma.webhook.createMany({
      data: Array.from({ length: 19 }, (_, i) => ({
        tenantId: owner.tenantId,
        name: `w${i}`,
        url: `${HOST}/w${i}`,
        secret: 'x',
        events: ['lead.created'],
      })),
    });
    const over = await http()
      .post('/settings/webhooks')
      .set(asOwner(owner))
      .send({ name: 'uno más', url: `${HOST}/more`, events: ['lead.created'] });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe('webhook_limit_reached');
  }, 20_000);

  it('anonimizar a un inquilino y borrar un contacto vacían lo que se envió sobre ellos', async () => {
    const owner = await newOwner('whr-rgpd');
    const hook = await newWebhook(owner, 'rgpd');
    // Crear el contacto envía un aviso de verdad: se contesta y se espera.
    nock(HOST).persist().post('/rgpd').reply(200, 'ok');
    const customer = await http()
      .post('/customers')
      .set(asOwner(owner))
      .send({
        customerType: 'individual',
        firstName: 'Ana',
        lastName: 'Prueba',
        email: `ana-${Date.now()}@example.test`,
      });
    expect(customer.status).toBe(201);
    const lead = await http()
      .post('/leads')
      .set(asOwner(owner))
      .send({ firstName: 'Leo', email: `leo-${Date.now()}@example.test` });
    expect(lead.status).toBe(201);
    await waitFor(
      async () =>
        (await prisma.webhookDelivery.count({
          where: { webhookId: hook.id, status: 'success' },
        })) === 1,
    );

    const about = (payload: object, status = 'success') =>
      delivery(owner.tenantId, hook.id, { payload, status, errorMessage: 'HTTP 500: Ana' });
    const ofCustomer = await about({ customerId: customer.body.id, scope: { name: 'Ana' } });
    const unsent = await about({ customerId: customer.body.id }, 'pending');
    const ofLead = await about({ leadId: lead.body.id, scope: { name: 'Leo' } });
    const other = await about({ customerId: '00000000-0000-7000-8000-000000000000' });

    const anon = await http()
      .post(`/rgpd/customers/${customer.body.id}/anonymize`)
      .set(asOwner(owner))
      .send({});
    expect([200, 201, 204]).toContain(anon.status);
    expect((await row(ofCustomer.id)).payload).toEqual({});
    expect((await row(ofCustomer.id)).errorMessage).toBeNull();
    expect((await row(unsent.id)).status).toBe('failed');
    expect((await row(ofLead.id)).payload).not.toEqual({});

    const removed = await http().delete(`/leads/${lead.body.id}`).set(asOwner(owner));
    expect([200, 204]).toContain(removed.status);
    expect((await row(ofLead.id)).payload).toEqual({});
    expect((await row(other.id)).payload).not.toEqual({});

    const retry = await http()
      .post(`/settings/webhooks/${hook.id}/deliveries/${unsent.id}/retry`)
      .set(asOwner(owner));
    expect(retry.status).toBe(400);
    expect(retry.body.code).toBe('delivery_data_erased');
  }, 30_000);

  it('anonimizar el negocio quita también el nombre y la dirección del webhook', async () => {
    const owner = await newOwner('whr-tenant');
    const hook = await newWebhook(owner, 'token-secreto');
    const res = await http()
      .post(`/v1/admin/tenants/${owner.tenantId}/anonymize`)
      .set(asAdmin())
      .send({ reason: 'Prueba de borrado', ...(await anonymizeNow(prisma, owner.tenantId)) });
    expect([200, 201, 204]).toContain(res.status);
    const saved = await prisma.webhook.findUniqueOrThrow({ where: { id: hook.id } });
    expect(saved.url).toBe('');
    expect(saved.name).not.toContain('token-secreto');
  }, 30_000);

  it('«Hoy» no cuenta los webhooks revocados ni los envíos de prueba', async () => {
    const owner = await newOwner('whr-today');
    const hook = await newWebhook(owner, 'today');
    await delivery(owner.tenantId, hook.id, { status: 'failed', payload: { test: true } });
    const mine = async () => {
      const res = await http().get('/v1/admin/today?fresh=1').set(asAdmin());
      expect(res.status).toBe(200);
      return (
        res.body.failedWebhooks as { tenantId: string; failedCount: number; lastError: string }[]
      ).find((t) => t.tenantId === owner.tenantId);
    };
    expect(await mine()).toBeUndefined();
    await delivery(owner.tenantId, hook.id, { status: 'failed', errorMessage: 'HTTP 500: no' });
    expect(await mine()).toMatchObject({ failedCount: 1, lastError: 'HTTP 500: no' });
    await http().delete(`/settings/webhooks/${hook.id}`).set(asOwner(owner));
    await prisma.webhook.update({
      where: { id: hook.id },
      data: { isActive: false, revokedAt: new Date() },
    });
    expect(await mine()).toBeUndefined();
  }, 40_000);

  it('la limpieza borra por tandas, también los pendientes viejos', async () => {
    const owner = await newOwner('whr-clean');
    const hook = await newWebhook(owner, 'clean');
    const veryOld = new Date(Date.now() - 4000 * DAY);
    const olds = await Promise.all(
      ['success', 'failed', 'pending'].map((status) =>
        delivery(owner.tenantId, hook.id, { status, at: veryOld }),
      ),
    );
    const recent = await delivery(owner.tenantId, hook.id, { status: 'pending' });
    const result = await service().cleanupDeliveries(3650, { batchSize: 1 });
    expect(result.deleted).toBeGreaterThanOrEqual(3);
    expect(result.remaining).toBe(false);
    expect(
      await prisma.webhookDelivery.count({ where: { id: { in: olds.map((d) => d.id) } } }),
    ).toBe(0);
    expect(await row(recent.id)).toBeDefined();
  });

  it('plazo fuera de rango 400, soporte solo mira, y el registro guarda plazo y borrados', async () => {
    for (const days of ['3', '0', '1000000000', '8.5']) {
      const res = await http()
        .get(`/v1/admin/webhooks-cleanup/stats?olderThanDays=${days}`)
        .set(asAdmin());
      expect(res.status).toBe(400);
    }
    const run = await http()
      .post('/v1/admin/webhooks-cleanup/run')
      .set(asAdmin())
      .send({ olderThanDays: 3600 });
    expect(run.status).toBe(200);
    const entry = await prisma.superAdminAuditLog.findFirst({
      where: { action: 'admin.webhooks_cleanup.run' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(entry?.changes).toMatchObject({
      values: { olderThanDays: 3600 },
      result: { deleted: run.body.deleted, olderThanDays: 3600 },
    });

    const support = await seedSuperAdmin('wh-review-support');
    await prisma.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    const login = await http()
      .post('/v1/admin/auth/login')
      .send({ email: support.email, password: support.password });
    const auth = { Authorization: `Bearer ${login.body.accessToken}` };
    expect((await http().get('/v1/admin/webhooks-cleanup/stats').set(auth)).status).toBe(200);
    expect((await http().post('/v1/admin/webhooks-cleanup/run').set(auth).send({})).status).toBe(
      403,
    );
  });

  it('la limpieza nocturna deja constancia y avisa si falla', async () => {
    await prisma.$executeRaw`DELETE FROM security_alert_states WHERE kind = 'webhooks_cleanup'`;
    const since = new Date();
    const cron = app.get(WebhooksCleanupService);
    await cron.dailyCleanup();
    let stats = await http().get('/v1/admin/webhooks-cleanup/stats').set(asAdmin());
    expect(stats.body.lastAutomaticRun).toMatchObject({ error: null });

    jest.spyOn(service(), 'cleanupDeliveries').mockRejectedValueOnce(new Error('disco lleno'));
    await cron.dailyCleanup();
    stats = await http().get('/v1/admin/webhooks-cleanup/stats').set(asAdmin());
    expect(stats.body.lastAutomaticRun.error).toBe('disco lleno');
    expect(
      await prisma.superAdminNotification.count({
        where: { type: 'webhooks.cleanup_failed', createdAt: { gte: since } },
      }),
    ).toBe(1);
  });

  async function expectHalfDoneRetried(
    table: 'processed_stripe_events' | 'gocardless_tenant_events',
    column: 'id' | 'event_id',
    id: string,
    mark: () => Promise<boolean>,
    complete: () => Promise<void>,
  ): Promise<void> {
    const age = () =>
      prisma.$executeRawUnsafe(
        `UPDATE ${table} SET received_at = now() - interval '1 hour' WHERE ${column} = $1`,
        id,
      );
    expect(await mark()).toBe(true);
    // Recién anotado y sin terminar: error, para que el proveedor insista.
    await expect(mark()).rejects.toMatchObject({ status: 409 });
    await age();
    expect(await mark()).toBe(true);
    await complete();
    await age();
    expect(await mark()).toBe(false);
    await prisma.$executeRawUnsafe(`DELETE FROM ${table} WHERE ${column} = $1`, id);
  }

  it('Stripe: un aviso que se quedó a medias vuelve a entrar; uno terminado, no', async () => {
    const events = app.get(StripeEventsService, { strict: false });
    const id = `evt_review_stripe_${Date.now()}`;
    await expectHalfDoneRetried(
      'processed_stripe_events',
      'id',
      id,
      () => events.markProcessed(id, 'x'),
      () => events.markCompleted(id),
    );
  });

  it('GoCardless: un aviso que se quedó a medias vuelve a entrar; uno terminado, no', async () => {
    const events = app.get(GoCardlessEventsService, { strict: false });
    const owner = await registerVerifiedUser(app, 'wh-review-gc');
    tenantIds.push(owner.tenantId);
    const id = `evt_review_gocardless_${Date.now()}`;
    await expectHalfDoneRetried(
      'gocardless_tenant_events',
      'event_id',
      id,
      () => events.markProcessed(owner.tenantId, id, 'x'),
      () => events.markCompleted(owner.tenantId, id),
    );
  });

  it('GoCardless: un aviso anterior a la separación por negocio no se repite', async () => {
    const events = app.get(GoCardlessEventsService, { strict: false });
    const owner = await registerVerifiedUser(app, 'wh-review-gcold');
    tenantIds.push(owner.tenantId);
    const id = `evt_review_previous_${Date.now()}`;
    const previous = await prisma.processedGoCardlessEvent.create({
      data: { id, eventType: 'x' },
    });
    // A medias y reciente: se está procesando.
    await expect(events.markProcessed(owner.tenantId, id, 'x')).rejects.toMatchObject({
      status: 409,
    });
    await prisma.processedGoCardlessEvent.update({
      where: { id: previous.id },
      data: { completedAt: new Date() },
    });
    expect(await events.markProcessed(owner.tenantId, id, 'x')).toBe(false);
    await prisma.processedGoCardlessEvent.delete({ where: { id } });
  });
});
