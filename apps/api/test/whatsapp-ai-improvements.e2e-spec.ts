import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Mejoras de la IA de WhatsApp: proveedor de respaldo, prueba con la cuenta de
 * demostración, precios escritos a mano, coste y margen, lista de negocios y
 * avisos del límite.
 */
describe('IA de WhatsApp: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let adminAuth: { Authorization: string };
  const GOOD_KEY = 'sk-plataforma-de-prueba-123';
  const BAD_KEY = 'invalid-clave-de-prueba-123456';
  let seq = 0;

  /** Deja la IA de la plataforma como recién instalada. */
  const reset = async () => {
    await db.superAdminNotification.deleteMany({ where: { type: { startsWith: 'whatsapp_ai.' } } });
    await db.platformWhatsappAiSettings.deleteMany({});
  };

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    const admin = await seedSuperAdmin('wa-imp');
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
    await reset();
  });

  afterAll(async () => {
    await reset();
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  const platform = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).put('/admin/whatsapp-ai').set(adminAuth).send(body);
  const probe = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).post('/admin/whatsapp-ai/test').set(adminAuth).send(body);
  const get = (path: string) => request(app.getHttpServer()).get(path).set(adminAuth);

  async function tenantWithAssistant(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'whatsapp_business', true);
    const tenantId = (await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    seq += 1;
    const phoneNumberId = `5${Date.now()}${seq}`;
    const connect = async () => {
      await request(app.getHttpServer())
        .put('/settings/whatsapp')
        .set(auth)
        .send({ phoneNumberId, accessToken: 'EAAG-token-de-prueba-555555', enabled: true })
        .expect(200);
      await request(app.getHttpServer())
        .put('/settings/whatsapp/assistant')
        .set(auth)
        .send({ assistantEnabled: true })
        .expect(200);
    };
    await connect();
    const inbound = (body: string, from = '34655443322') => {
      seq += 1;
      return request(app.getHttpServer())
        .post('/webhooks/whatsapp')
        .send({
          entry: [
            {
              changes: [
                {
                  value: {
                    metadata: { phone_number_id: phoneNumberId },
                    contacts: [{ wa_id: from, profile: { name: 'Marta Ruiz' } }],
                    messages: [
                      {
                        id: `wamid.imp-${Date.now()}-${seq}`,
                        from,
                        timestamp: String(Math.floor(Date.now() / 1000)),
                        type: 'text',
                        text: { body },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        })
        .expect(200);
    };
    return { auth, tenantId, inbound, connect };
  }

  /** Lo que hace el asistente va en segundo plano. */
  async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 0; i < 60 && !ok(value); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      value = await read();
    }
    return value;
  }
  const settle = () => new Promise((r) => setTimeout(r, 700));
  const replies = (tenantId: string) =>
    db.whatsappMessage.findMany({ where: { tenantId, sender: 'assistant' } });
  const handoffs = (tenantId: string) =>
    db.notification.findMany({ where: { tenantId, type: 'whatsapp.handoff' } });
  it('si falla el principal responde el respaldo; si fallan los dos, una persona', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: BAD_KEY }).expect(200);
    const saved = await platform({
      backup: { enabled: true, provider: 'minimax', apiKey: GOOD_KEY },
    }).expect(200);
    expect(saved.body.backup).toMatchObject({
      enabled: true,
      model: 'MiniMax-M2',
      keyLast4: '-123',
    });
    // La clave del respaldo tampoco viaja a otro destino.
    const moved = await platform({ backup: { provider: 'openai' } });
    expect(moved.body.code).toBe('ai_key_required_for_destination');
    // Guardar el respaldo no ha tocado el principal.
    expect(saved.body).toMatchObject({ enabled: true, provider: 'openai' });

    const t = await tenantWithAssistant('wa-imp-backup');
    await t.inbound('¿Cuánto cuesta?', '34600100001');
    const sent = await until(
      () => replies(t.tenantId),
      (r) => r.length >= 1,
    );
    expect(sent[0]!.aiKeySource).toBe('platform');
    expect(await handoffs(t.tenantId)).toHaveLength(0);
    const usage = await db.aiUsageEvent.findMany({ where: { tenantId: t.tenantId } });
    expect(usage.map((u) => u.model)).toEqual(['MiniMax-M2']);
    const notice = await db.superAdminNotification.findFirstOrThrow({
      where: { type: 'whatsapp_ai.failing' },
    });
    expect(notice.body).toContain('proveedor de respaldo');
    const page = (await get('/admin/whatsapp-ai')).body;
    expect(page.health.failingSince).toBeTruthy();
    expect(page.backup.health).toMatchObject({ failingSince: null });
    expect(page.backup.health.lastOkAt).toBeTruthy();

    await platform({ backup: { apiKey: BAD_KEY } }).expect(200);
    await t.inbound('¿Hay alguien?', '34600100002');
    await until(
      () => handoffs(t.tenantId),
      (n) => n.length >= 1,
    );
    expect(await replies(t.tenantId)).toHaveLength(1);
    expect(await db.superAdminNotification.count({ where: { type: 'whatsapp_ai.failing' } })).toBe(
      2,
    );
    const row = (await get('/admin/whatsapp-ai/tenants')).body.find(
      (r: { tenantId: string }) => r.tenantId === t.tenantId,
    );
    expect(row.lastError).toContain('Respaldo');
    expect(row.lastErrorAt).toBeTruthy();
    await platform({ backup: { removeKey: true } }).expect(200);
  });

  it('«Probar» usa el prompt de la demo y da tiempo, tokens y coste', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const owner = await registerVerifiedUser(app, 'wa-imp-demo');
    await db.tenant.update({
      where: { slug: owner.slug },
      data: { tags: [DEMO_TENANT_TAG], name: 'Trasteros Demostración' },
    });
    const known = (await probe({ message: '¿Cuánto cuesta?' })).body;
    expect(known).toMatchObject({
      ok: true,
      demoName: 'Trasteros Demostración',
      metrics: { inputTokens: 100, outputTokens: 20, priceSource: 'known' },
    });
    expect(known.sample).not.toContain('[[');
    expect(known.metrics.latencyMs).toBeGreaterThanOrEqual(0);
    // gpt-4o-mini: 0,15 y 0,60 $ por millón.
    expect(known.metrics.costUsd).toBeCloseTo(0.000027, 9);

    // Modelo sin precio: estimado, o con el escrito y sin guardar.
    expect((await probe({ model: 'modelo-raro' })).body.metrics.priceSource).toBe('estimate');
    const written = (
      await probe({ model: 'modelo-raro', inputPerMTokUsd: 10, outputPerMTokUsd: 20 })
    ).body;
    expect(written.metrics.priceSource).toBe('custom');
    expect(written.metrics.costUsd).toBeCloseTo(0.0014, 9);
    expect((await get('/admin/whatsapp-ai')).body.modelPrices).toEqual([]);
    expect(
      await db.platformAiUsageEvent.count({ where: { feature: 'whatsapp_test' } }),
    ).toBeGreaterThanOrEqual(3);
    await db.tenant.update({ where: { slug: owner.slug }, data: { tags: [] } });
    await db.platformAiUsageEvent.deleteMany({ where: { feature: 'whatsapp_test' } });
  });

  it('coste del mes con el precio escrito y margen frente al extra', async () => {
    // El cambio dólar-euro es el de Finanzas, el mismo para las dos IA.
    const finance =
      (await db.platformFinanceSettings.findFirst()) ??
      (await db.platformFinanceSettings.create({ data: {} }));
    await db.platformFinanceSettings.update({
      where: { id: finance.id },
      data: { usdEurRate: 0.5 },
    });
    const before = (await get('/admin/whatsapp-ai/costs')).body;
    expect(before.usdEurRate).toBe(0.5);
    const saved = await platform({
      enabled: true,
      provider: 'openai',
      model: 'modelo-raro',
      apiKey: GOOD_KEY,
      modelPrices: [{ model: 'modelo-raro', inputPerMTokUsd: 10, outputPerMTokUsd: 20 }],
    }).expect(200);
    expect(saved.body.modelsWithoutPrice).toEqual([]);
    await platform({
      modelPrices: [{ model: 'x', inputPerMTokUsd: 1, outputPerMTokUsd: null }],
    }).expect(400);

    const t = await tenantWithAssistant('wa-imp-cost');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'active' } });
    const addon = await db.subscriptionAddon.upsert({
      where: { slug: 'addon-whatsapp-business' },
      update: {},
      create: {
        slug: 'addon-whatsapp-business',
        name: 'WhatsApp Business',
        priceMonthly: 29,
        feature: 'whatsapp_business',
      },
    });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId: t.tenantId, addonId: addon.id, priceMonthly: 29 },
    });
    await t.inbound('hola', '34600100003');
    await until(
      () => replies(t.tenantId),
      (r) => r.length >= 1,
    );

    const costs = (await get('/admin/whatsapp-ai/costs')).body;
    const model = costs.models.find((m: { model: string }) => m.model === 'modelo-raro');
    // 100 × 10 $ + 20 × 20 $ por millón, a 0,5 € el dólar.
    expect(model).toMatchObject({ calls: 1, priceSource: 'custom' });
    expect(model.costEur).toBeCloseTo(0.0007, 4);
    expect(costs.replies).toBe(before.replies + 1);
    expect(costs.forecastEur).toBeGreaterThanOrEqual(costs.costEur);
    expect(costs.addon.paying).toBe(before.addon.paying + 1);
    // Sin IVA.
    expect(costs.addon.revenueEur).toBeGreaterThan(before.addon.revenueEur);
    expect(costs.addon.revenueEur - before.addon.revenueEur).toBeLessThanOrEqual(29);
    expect(costs.addon.marginEur).toBeCloseTo(costs.addon.revenueEur - costs.forecastEur, 1);

    const row = (await get('/admin/whatsapp-ai/tenants')).body.find(
      (r: { tenantId: string }) => r.tenantId === t.tenantId,
    );
    expect(row).toMatchObject({
      responding: true,
      aiMode: 'platform',
      ownLimit: null,
      limit: 300,
      platformReplies: 1,
      atLimit: false,
      withoutAi: false,
    });
    expect(row.paysEur).toBeGreaterThan(0);

    // Quitar el precio: vuelve a ser una estimación.
    const removed = await platform({
      modelPrices: [{ model: 'modelo-raro', inputPerMTokUsd: null, outputPerMTokUsd: null }],
    }).expect(200);
    expect(removed.body.modelsWithoutPrice).toEqual(['modelo-raro']);
    await db.tenantSubscriptionAddon.deleteMany({ where: { tenantId: t.tenantId } });
    await db.platformFinanceSettings.update({
      where: { id: finance.id },
      data: { usdEurRate: finance.usdEurRate },
    });
  });

  it('avisos del 80 % y del 100 %: al negocio siempre, al super admin si lo activa', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const superLimit = () =>
      db.superAdminNotification.findMany({ where: { type: 'whatsapp_ai.tenant_limit' } });
    const run = async (slug: string, from: string) => {
      const t = await tenantWithAssistant(slug);
      await request(app.getHttpServer())
        .put(`/admin/tenants/${t.tenantId}/whatsapp-ai`)
        .set(adminAuth)
        .send({ aiMonthlyLimit: 5 })
        .expect(200);
      for (let i = 1; i <= 5; i += 1) {
        await t.inbound(`pregunta ${i}`, from);
        await until(
          () => replies(t.tenantId),
          (r) => r.length >= i,
        );
      }
      await settle();
      return t;
    };
    const notices = (tenantId: string, type: string) =>
      db.notification.findMany({ where: { tenantId, type } });

    // Apagado de fábrica.
    const off = await run('wa-imp-off', '34600100004');
    expect(await notices(off.tenantId, 'whatsapp.ai_limit_near')).toHaveLength(1);
    // El del 100 % sale con la última respuesta, sin esperar otro mensaje.
    expect(await notices(off.tenantId, 'whatsapp.ai_unavailable')).toHaveLength(1);
    expect(await superLimit()).toHaveLength(0);

    await platform({ limitAlertsEnabled: true }).expect(200);
    const on = await run('wa-imp-on', '34600100005');
    const both = await superLimit();
    expect(both).toHaveLength(2);
    expect(both.every((n) => n.link === `/admin/tenants/${on.tenantId}`)).toBe(true);

    const rows = (await get('/admin/whatsapp-ai/tenants')).body;
    expect(rows.find((r: { tenantId: string }) => r.tenantId === on.tenantId)).toMatchObject({
      atLimit: true,
      ownLimit: 5,
      withoutAi: true,
    });
    const card = (await get(`/admin/tenants/${on.tenantId}/whatsapp-ai`)).body;
    expect(card.history).toHaveLength(1);
    expect(card.history[0]).toMatchObject({ aiMonthlyLimit: 5, aiMode: null });
  });

  it('tokens máximos: se guardan y se validan', async () => {
    expect((await platform({ maxOutputTokens: 1500 }).expect(200)).body.maxOutputTokens).toBe(1500);
    await platform({ maxOutputTokens: 10 }).expect(400);
    expect((await platform({ maxOutputTokens: null }).expect(200)).body.maxOutputTokens).toBeNull();
  });
});
