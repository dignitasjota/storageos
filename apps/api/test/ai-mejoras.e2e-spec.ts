import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AiSpendWatchService } from '../src/modules/admin/ai-spend-watch.service';
import { AiQuotaService } from '../src/modules/ai/ai-quota.service';
import { PlatformAiSettingsService } from '../src/modules/ai/platform-ai-settings.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-ai-mejoras@storageos.local';
const SUPPORT_EMAIL = 'soporte-ai-mejoras@storageos.local';
const OWN_KEY = 'sk-ant-propia-de-prueba-9876';
const MODEL = 'claude-sonnet-4-6';

/** Mejoras del Asistente IA: prueba, coste y margen, tope, modelos e historial. */
describe('Asistente IA: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let supportToken: string;
  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${token}` });
  const support = () => ({ Authorization: `Bearer ${supportToken}` });
  const save = (body: Record<string, unknown>) =>
    http().put('/admin/ai-settings').set(admin()).send(body).expect(200);

  async function tenant(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'pro');
    return { ...owner, auth: { Authorization: `Bearer ${owner.accessToken}` } };
  }

  async function login(email: string) {
    const res = await http().post('/admin/auth/login').send({ email, password: 'AdminTest!23' });
    return res.body.accessToken as string;
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    const passwordHash = await argonHash('AdminTest!23');
    for (const [email, role] of [
      [ADMIN_EMAIL, 'superadmin'],
      [SUPPORT_EMAIL, 'support'],
    ] as const) {
      await db.superAdmin.deleteMany({ where: { email } });
      await db.superAdmin.create({ data: { email, passwordHash, fullName: 'Admin IA', role } });
    }
    await db.platformAiSettings.deleteMany({});
    app = await createTestApp();
    token = await login(ADMIN_EMAIL);
    supportToken = await login(SUPPORT_EMAIL);
  });

  afterAll(async () => {
    await db.platformAiSettings.deleteMany({});
    await db.platformAiUsageEvent.deleteMany({});
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  afterEach(async () => {
    await db.platformAiSettings.deleteMany({});
    await app.get(PlatformAiSettingsService, { strict: false }).refresh();
  });

  it('la prueba dice cuánto tarda y lo que cuesta, sin guardar nada', async () => {
    const ok = await http()
      .post('/admin/ai-settings/test')
      .set(admin())
      .send({ apiKey: 'sk-ant-escrita-sin-guardar-1234', model: MODEL })
      .expect(200);
    expect(ok.body).toMatchObject({ ok: true, model: MODEL, inputTokens: 12, outputTokens: 3 });
    expect(ok.body.latencyMs).toEqual(expect.any(Number));
    // 12 de entrada a 3 $ y 3 de salida a 15 $ por millón.
    expect(ok.body.costUsd).toBeCloseTo(0.000081, 9);

    const bad = await http()
      .post('/admin/ai-settings/test')
      .set(admin())
      .send({ apiKey: 'invalid-clave-de-prueba-123456' })
      .expect(200);
    expect(bad.body).toMatchObject({ ok: false, costUsd: null });
    expect((await http().get('/admin/ai-settings').set(admin())).body.panelKeyConfigured).toBe(
      false,
    );
  });

  it('informe del mes: coste por función y día, media por consulta y márgenes', async () => {
    const owner = await tenant('aimejreport');
    const at = new Date('2025-03-10T12:00:00Z');
    const window = { gte: new Date('2025-02-27T00:00:00Z'), lt: new Date('2025-04-02T00:00:00Z') };
    await db.aiUsageEvent.deleteMany({ where: { createdAt: window } });
    await db.platformAiUsageEvent.deleteMany({ where: { createdAt: window } });
    const base = { tenantId: owner.tenantId, model: MODEL, createdAt: at };
    await db.aiUsageEvent.createMany({
      data: [
        // Dos consultas del panel (reserva) y sus llamadas: 3 $ en total.
        { ...base, feature: 'chat', countsAsQuery: true },
        { ...base, feature: 'chat', countsAsQuery: true },
        { ...base, feature: 'chat', inputTokens: 1_000_000 },
        // Una respuesta del chat web: 1,5 $.
        { ...base, feature: 'web_chat', countsAsQuery: true },
        { ...base, feature: 'web_chat', inputTokens: 500_000 },
        // WhatsApp va aparte y lo hecho con su clave no cuesta.
        { ...base, feature: 'whatsapp', inputTokens: 1_000_000 },
        { ...base, feature: 'chat', inputTokens: 9_000_000, ownKey: true },
        // 31 de marzo a las 23:30 de Madrid: sigue siendo marzo.
        {
          ...base,
          feature: 'chat',
          outputTokens: 100_000,
          createdAt: new Date('2025-03-31T21:30:00Z'),
        },
      ],
    });
    await db.platformAiUsageEvent.create({
      data: { feature: 'ai_test', model: MODEL, outputTokens: 100_000, createdAt: at },
    });

    const res = await http()
      .get('/admin/ai-settings/report?month=2025-03')
      .set(support())
      .expect(200);
    const r = res.body;
    expect(r).toMatchObject({
      month: '2025-03',
      costUsd: 7.5,
      whatsappCostUsd: 3,
      queries: 2,
      webReplies: 1,
      lowSample: true,
    });
    // (3 + 1,5) $ entre 2 consultas; el chat web, aparte.
    expect(r.avgCostPerQueryUsd).toBeCloseTo(2.25, 6);
    expect(r.avgCostPerWebReplyUsd).toBeCloseTo(1.5, 6);
    expect(r.byFeature.map((f: { feature: string }) => f.feature)).toEqual([
      'chat',
      'web_chat',
      'ai_test',
    ]);
    expect(r.days).toHaveLength(31);
    // Por día cuentan las del panel y las respuestas del chat web.
    expect(r.days[9]).toMatchObject({ date: '2025-03-10', queries: 3, costUsd: 6 });
    expect(r.days[30]).toMatchObject({ date: '2025-03-31', costUsd: 1.5 });
    expect(r.rows.length).toBeGreaterThanOrEqual(4);

    const extra = r.extras.find((e: { slug: string }) => e.slug === 'addon-ai-extra');
    expect(extra.queries).toBeGreaterThan(0);
    expect(extra.fullUseCostEur).toBeCloseTo(extra.queries * 2.25 * r.usdEurRate, 1);
    expect(extra.marginEur).toBeCloseTo(extra.priceEur - extra.fullUseCostEur, 1);
    const pro = r.plans.find((p: { slug: string }) => p.slug === 'pro');
    expect(pro.tenants).toBeGreaterThanOrEqual(1);
    expect(pro.avgCostEur).toBeGreaterThan(0);
    expect(pro.marginEur).toBeCloseTo(pro.priceEur - pro.avgCostEur, 1);
    expect(pro.fullUseCostEur).toBeGreaterThan(0);

    await http().get('/admin/ai-settings/report?month=2025-13').set(admin()).expect(400);
    await db.platformAiUsageEvent.deleteMany({ where: { createdAt: window } });
  });

  it('el tope de gasto está apagado; al alcanzarlo pausa la IA salvo con clave propia', async () => {
    const owner = await tenant('aimejcap');
    const withKey = await tenant('aimejcapown');
    await http().put('/ai/settings').set(withKey.auth).send({ apiKey: OWN_KEY }).expect(200);
    await db.aiUsageEvent.create({
      data: { tenantId: owner.tenantId, feature: 'chat', model: MODEL, inputTokens: 2_000_000 },
    });
    const chat = (auth: { Authorization: string }) =>
      http().post('/ai/chat').set(auth).send({ content: 'Hola' });

    // Sin tope (lo de por defecto) se responde aunque se haya gastado.
    await save({ monthlyCostAlertUsd: null });
    expect((await http().get('/admin/ai-settings').set(admin())).body.monthlyCostCapUsd).toBeNull();
    await chat(owner.auth).expect(200);

    await save({ monthlyCostCapUsd: 1 });
    const queriesBefore = await db.aiUsageEvent.count({
      where: { tenantId: owner.tenantId, countsAsQuery: true },
    });
    const blocked = await chat(owner.auth);
    expect([blocked.status, blocked.body.code]).toEqual([503, 'ai_spend_cap_reached']);
    // No gasta consulta ni le habla del gasto de la plataforma.
    expect(blocked.body.message).not.toContain('$');
    expect(
      await db.aiUsageEvent.count({ where: { tenantId: owner.tenantId, countsAsQuery: true } }),
    ).toBe(queriesBefore);
    const quota = app.get(AiQuotaService, { strict: false });
    expect(await quota.reserveWeb(owner.tenantId, MODEL)).toEqual({ kind: 'limit' });
    await chat(withKey.auth).expect(200);

    const usage = await http().get('/admin/ai-settings/usage').set(admin()).expect(200);
    expect(usage.body).toMatchObject({ capUsd: 1, capReached: true });

    // El super admin se entera, una sola vez.
    // (Cada escalón se avisa una vez al mes: se olvida lo de otras ejecuciones.)
    await db.securityAlertState.deleteMany({ where: { kind: 'ai_spend' } });
    const since = new Date();
    const watch = app.get(AiSpendWatchService, { strict: false });
    expect((await watch.check()).level).toBe('capped');
    expect((await watch.check()).level).toBeNull();
    const notices = await db.superAdminNotification.findMany({
      where: { type: 'ai.spend_alert', createdAt: { gte: since } },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.title).toContain('IA pausada');

    // 0 = bloqueada; vacío = sin tope.
    await save({ monthlyCostCapUsd: 0 });
    expect((await chat(owner.auth)).status).toBe(503);
    await save({ monthlyCostCapUsd: null });
    await chat(owner.auth).expect(200);
  });

  it('el área de clientes y las redacciones pueden usar otro modelo', async () => {
    const owner = await tenant('aimejmodels');
    const customerId = await createCustomer(app, owner.accessToken);
    await save({ model: MODEL, draftModel: 'claude-haiku-5-5', portalModel: 'claude-sonnet-5-5' });

    await http().post('/ai/suggest-reply').set(owner.auth).send({ customerId }).expect(200);
    await http().post('/ai/chat').set(owner.auth).send({ content: 'Hola' }).expect(200);
    const reservations = await db.aiUsageEvent.findMany({
      where: { tenantId: owner.tenantId, countsAsQuery: true },
      orderBy: { createdAt: 'asc' },
      select: { feature: true, model: true },
    });
    expect(reservations[0]).toEqual({ feature: 'suggest_reply', model: 'claude-haiku-5-5' });
    expect(reservations[1]!.feature).toBe('chat');
    expect(reservations[1]!.model).not.toBe('claude-haiku-5-5');
    const settings = app.get(PlatformAiSettingsService, { strict: false });
    expect(settings.modelFor('portal')).toBe('claude-sonnet-5-5');
    expect(settings.modelFor('chat')).toBeNull();
  });

  it('el historial dice quién cambió qué, sin la clave; la lista de modelos responde', async () => {
    await save({ apiKey: 'sk-ant-clave-del-historial-4321', monthlyQueryLimit: 120 });
    await save({ monthlyCostCapUsd: 40 });
    const history = await http().get('/admin/ai-settings/history').set(support()).expect(200);
    expect(history.body[0]).toMatchObject({
      author: 'Admin IA',
      changes: [{ label: 'Tope de gasto ($)', detail: 'vacío → 40' }],
    });
    expect(history.body[1].changes).toEqual(
      expect.arrayContaining([
        { label: 'Clave de Anthropic', detail: 'cambiada' },
        { label: 'Consultas al mes por tenant', detail: '300 → 120' },
      ]),
    );
    expect(JSON.stringify(history.body)).not.toContain('del-historial');

    const models = await http().get('/admin/ai-settings/models').set(support()).expect(200);
    expect(models.body.live).toBe(false);
    expect(models.body.models.length).toBeGreaterThan(0);

    await http()
      .put('/admin/ai-settings')
      .set(support())
      .send({ monthlyCostCapUsd: 1 })
      .expect(403);
  });
});
