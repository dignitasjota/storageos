import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { withAdminDb, cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Modo recuperación (`RECOVERY_WORKER_MODE=true`): suscripciones de Stripe,
 * pase de visita, gateway/latido de accesos y escrituras públicas se cortan
 * con 503 `recovery_blocked` ANTES de escribir nada. Con el modo normal, lo
 * mismo responde como antes (regresión).
 */
const RECOVERY_ENV = { RECOVERY_WORKER_MODE: 'true', RECOVERY_QUEUE_ALLOWLIST: 'none' };

describe('Recuperación: bloqueos de Stripe, accesos y escrituras públicas (e2e)', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());
  let saved: NodeJS.ProcessEnv;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  beforeEach(() => {
    saved = { ...process.env };
  });

  afterEach(() => {
    process.env = saved;
  });

  function recovery() {
    Object.assign(process.env, RECOVERY_ENV);
  }

  it('gateway POST y latido responden 503 con Retry-After sin cuerpo procesado', async () => {
    recovery();
    const events = await http().post('/v1/gateway/events').send({ events: [] });
    expect(events.status).toBe(503);
    expect(events.headers['retry-after']).toBeDefined();
    expect(events.body.code).toBe('recovery_blocked');
    const hb = await http().post('/v1/access/heartbeat').send({ deviceId: 'x' });
    expect(hb.status).toBe(503);
    expect(hb.body.code).toBe('recovery_blocked');
    const maint = await http().get('/v1/gateway/maintenance');
    expect(maint.status).toBe(503);
  });

  it('escrituras públicas de valoraciones, clics y propuestas responden 503', async () => {
    recovery();
    expect((await http().post('/v1/public/reviews/abc').send({ npsScore: 10 })).status).toBe(503);
    expect((await http().post('/v1/public/platform-nps/abc').send({ score: 10 })).status).toBe(503);
    expect((await http().get('/v1/public/campaign-click/abc')).status).toBe(503);
    expect(
      (await http().get('/v1/public/offers/00000000-0000-4000-8000-000000000000/open')).status,
    ).toBe(503);
  });

  it('pase de visita: 503 antes de crear ninguna credencial', async () => {
    const owner = await registerVerifiedUser(app, 'rec-visit');
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `rec-visit-${Date.now()}@e2e.local`,
    });
    const link = await http()
      .post(`/customers/${customerId}/portal-link`)
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const login = await http()
      .post('/portal/login/consume')
      .send({ token: new URL(link.body.url).searchParams.get('token') });
    const portalAuth = { Authorization: `Bearer ${login.body.accessToken}` };

    recovery();
    const res = await http()
      .post('/portal/me/access/visitor')
      .set(portalAuth)
      .send({ name: 'Visita' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('recovery_blocked');
    const count = await withAdminDb((db) => db.accessCredential.count({ where: { customerId } }));
    expect(count).toBe(0);
  });

  it('suscripción Stripe: aplicar cupón responde 503 y no cambia la BD', async () => {
    const owner = await registerVerifiedUser(app, 'rec-stripe');
    await withAdminDb((db) =>
      db.tenantSubscription.update({
        where: { tenantId: owner.tenantId },
        data: { billingMode: 'stripe', stripeSubscriptionId: 'sub_recovery_test' },
      }),
    );
    recovery();
    const res = await http()
      .post('/settings/saas-billing/coupon')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ code: 'NOEXISTE' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('recovery_blocked');
    const sub = await withAdminDb((db) =>
      db.tenantSubscription.findUnique({
        where: { tenantId: owner.tenantId },
        select: { couponId: true, stripeSubscriptionId: true },
      }),
    );
    expect(sub?.couponId).toBeNull();
    expect(sub?.stripeSubscriptionId).toBe('sub_recovery_test');
  });

  it('modo normal: el gateway y el latido siguen respondiendo como antes', async () => {
    delete process.env.RECOVERY_WORKER_MODE;
    delete process.env.RECOVERY_QUEUE_ALLOWLIST;
    const events = await http().post('/v1/gateway/events').send({ events: [] });
    expect(events.status).not.toBe(503);
    const hb = await http().post('/v1/access/heartbeat').send({ deviceId: 'x' });
    expect(hb.status).toBe(401);
    expect(hb.body.code).toBe('device_auth_failed');
  });
});
