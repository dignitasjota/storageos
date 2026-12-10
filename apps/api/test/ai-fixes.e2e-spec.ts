import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformAiSettingsService } from '../src/modules/ai/platform-ai-settings.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-ai-fixes@storageos.local';
const OWN_KEY = 'sk-ant-propia-de-prueba-9876';

/** Arreglos del Asistente IA: límites, falta de clave, coste y pruebas. */
describe('Asistente IA: arreglos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${token}` });
  const save = (body: Record<string, unknown>) =>
    http().put('/admin/ai-settings').set(admin()).send(body).expect(200);

  async function tenant(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'pro');
    return { ...owner, auth: { Authorization: `Bearer ${owner.accessToken}` } };
  }

  /** El consumo se guarda sin esperar a la respuesta. */
  async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 0; i < 60 && !ok(value); i++) {
      await new Promise((r) => setTimeout(r, 50));
      value = await read();
    }
    return value;
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin IA arreglos',
        role: 'superadmin',
      },
    });
    await db.platformAiSettings.deleteMany({});
    app = await createTestApp();
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken as string;
  });

  afterAll(async () => {
    await db.platformAiSettings.deleteMany({});
    await db.platformAiUsageEvent.deleteMany({});
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.platformAiSettings.deleteMany({});
    await app.get(PlatformAiSettingsService, { strict: false }).refresh();
  });

  it('vacío es sin tope y 0 bloquea, sin avisar de que «se ha gastado»', async () => {
    const owner = await tenant('aifixlimits');

    await save({ monthlyQueryLimit: null, dailyUserLimit: null });
    const free = await http().get('/ai/usage').set(owner.auth).expect(200);
    expect(free.body).toMatchObject({ limit: null, dailyLimit: null });
    await http().post('/ai/chat').set(owner.auth).send({ content: 'Hola' }).expect(200);

    await save({ monthlyQueryLimit: 300, dailyUserLimit: 0 });
    const daily = await http().post('/ai/chat').set(owner.auth).send({ content: 'Hola' });
    expect(daily.status).toBe(429);
    expect(daily.body.code).toBe('ai_daily_limit_reached');

    await save({ dailyUserLimit: null, monthlyQueryLimit: 0 });
    const monthly = await http().post('/ai/chat').set(owner.auth).send({ content: 'Hola' });
    expect(monthly.status).toBe(429);
    expect(monthly.body.message).toContain('bloqueado');
    await new Promise((r) => setTimeout(r, 300));
    expect(
      await db.notification.count({ where: { tenantId: owner.tenantId, type: 'ai.limit' } }),
    ).toBe(0);
  });

  it('sin clave no responde nada ni gasta consultas; con la clave propia, sí', async () => {
    const owner = await tenant('aifixnokey');
    const customerId = await createCustomer(app, owner.accessToken);
    const settings = app.get(PlatformAiSettingsService, { strict: false });
    // Como en producción: sin clave no hay simulador.
    jest.spyOn(settings, 'simulated', 'get').mockReturnValue(false);

    expect((await http().get('/admin/ai-settings').set(admin())).body.source).toBe('none');
    for (const [path, body] of [
      ['/ai/chat', { content: 'Hola' }],
      ['/ai/chat/stream', { content: 'Hola' }],
      ['/ai/suggest-reply', { customerId }],
    ] as const) {
      const res = await http().post(path).set(owner.auth).send(body);
      expect([path, res.status, res.body.code]).toEqual([path, 503, 'ai_not_configured']);
    }
    expect(await db.aiUsageEvent.count({ where: { tenantId: owner.tenantId } })).toBe(0);

    await http().put('/ai/settings').set(owner.auth).send({ apiKey: OWN_KEY }).expect(200);
    await http().post('/ai/chat').set(owner.auth).send({ content: 'Hola' }).expect(200);
    const usage = await http().get('/ai/usage').set(owner.auth).expect(200);
    expect(usage.body).toMatchObject({ used: 0, ownQueries: 1 });
  });

  it('lo pagado con la clave del negocio queda como suyo también al sugerir respuesta', async () => {
    const owner = await tenant('aifixownkey');
    const customerId = await createCustomer(app, owner.accessToken);
    await http()
      .put('/ai/settings')
      .set(owner.auth)
      .send({ apiKey: OWN_KEY, model: 'claude-opus-5-5' })
      .expect(200);
    await http()
      .put(`/admin/tenants/${owner.tenantId}/ai-usage`)
      .set(admin())
      .send({ mode: 'own' })
      .expect(200);

    await http().post('/ai/suggest-reply').set(owner.auth).send({ customerId }).expect(200);

    const rows = await waitFor(
      () =>
        db.aiUsageEvent.findMany({
          where: { tenantId: owner.tenantId, countsAsQuery: false },
        }),
      (r) => r.length > 0,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ownKey).toBe(true);
  });

  it('el gasto valora la caché, deja WhatsApp aparte y coincide con Finanzas', async () => {
    const owner = await tenant('aifixcost');
    const usage = () => http().get('/admin/ai-settings/usage').set(admin()).expect(200);
    const before = (await usage()).body;
    const base = { tenantId: owner.tenantId, model: 'claude-sonnet-4-6', outputTokens: 0 };
    await db.aiUsageEvent.createMany({
      data: [
        // 1 M leído de caché: 0,30 $ (a precio de entrada serían 3 $).
        { ...base, feature: 'chat', inputTokens: 1_000_000, cacheReadTokens: 1_000_000 },
        { ...base, feature: 'whatsapp', inputTokens: 1_000_000 },
        { ...base, feature: 'whatsapp_own', inputTokens: 1_000_000 },
        { ...base, feature: 'chat', inputTokens: 0, countsAsQuery: true },
        { ...base, feature: 'web_chat', inputTokens: 0, countsAsQuery: true },
      ],
    });
    const after = (await usage()).body;
    expect(after.costUsd - before.costUsd).toBeCloseTo(0.3, 2);
    expect(after.whatsapp.costUsd - before.whatsapp.costUsd).toBeCloseTo(3, 2);
    expect(after.queries - before.queries).toBe(1);
    expect(after.webReplies - before.webReplies).toBe(1);

    const finance = await http().get('/admin/finance').set(admin()).expect(200);
    expect(finance.body.ai.costUsdThisMonth).toBeCloseTo(after.costUsd, 2);
    expect(finance.body.ai.whatsappCostUsdThisMonth).toBeCloseTo(after.whatsapp.costUsd, 2);
    await db.aiUsageEvent.deleteMany({ where: { tenantId: owner.tenantId } });
  });

  it('prueba lo escrito sin guardarlo, lo apunta y queda en el registro', async () => {
    await save({ apiKey: 'sk-ant-guardada-de-pruebas-1111', monthlyQueryLimit: 300 });
    const since = new Date();

    const bad = await http()
      .post('/admin/ai-settings/test')
      .set(admin())
      .send({ apiKey: 'invalid-clave-de-pruebas-2222' })
      .expect(200);
    expect(bad.body.ok).toBe(false);
    const ok = await http()
      .post('/admin/ai-settings/test')
      .set(admin())
      .send({ model: 'claude-opus-5-5', prompt: 'Hola' })
      .expect(200);
    expect(ok.body).toMatchObject({ ok: true, model: 'claude-opus-5-5' });
    expect((await http().get('/admin/ai-settings').set(admin())).body.panelKeyLast4).toBe('1111');
    expect(
      await db.platformAiUsageEvent.count({
        where: { feature: 'ai_test', createdAt: { gte: since } },
      }),
    ).toBe(1);

    await http()
      .post('/admin/ai-settings/test')
      .set(admin())
      .send({ prompt: 'a'.repeat(2001) })
      .expect(400);
    // Una clave a medias no se guarda.
    await http()
      .put('/admin/ai-settings')
      .set(admin())
      .send({ apiKey: 'sk-ant-corta' })
      .expect(400);

    await save({ monthlyQueryLimit: 5 });
    const log = await waitFor(
      () =>
        db.superAdminAuditLog.findMany({
          where: { action: { startsWith: 'admin.ai_settings.' }, occurredAt: { gte: since } },
          orderBy: { occurredAt: 'desc' },
        }),
      (r) => r.length >= 3,
    );
    expect(log[0]!.changes).toEqual({ monthlyQueryLimit: '300 → 5' });
    expect(log.filter((l) => l.action === 'admin.ai_settings.tested')).toHaveLength(2);
    expect(JSON.stringify(log)).not.toContain('de-pruebas');
  });

  it('un tenant que no existe da 404', async () => {
    const ghost = '00000000-0000-7000-8000-000000000000';
    await http().get(`/admin/tenants/${ghost}/ai-usage`).set(admin()).expect(404);
    await http()
      .put(`/admin/tenants/${ghost}/ai-usage`)
      .set(admin())
      .send({ monthlyLimit: 3 })
      .expect(404);
  });
});
