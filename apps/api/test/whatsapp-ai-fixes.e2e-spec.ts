import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Arreglos de la IA de WhatsApp: proveedor caído (paso a una persona y aviso
 * una sola vez), la clave guardada no viaja a otro destino, probar lo escrito,
 * respuestas a medias, consumo registrado, límites (0 y vacío) y el modo del
 * tenant a salvo al desconectar el número.
 */
describe('IA de WhatsApp: arreglos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let adminAuth: { Authorization: string };
  const GOOD_KEY = 'sk-plataforma-de-prueba-123';
  const BAD_KEY = 'invalid-clave-de-prueba-123456';
  let seq = 0;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    const admin = await seedSuperAdmin('wa-fix');
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
    await db.superAdminNotification.deleteMany({ where: { type: 'whatsapp_ai.failing' } });
    await db.platformWhatsappAiSettings.updateMany({
      data: { failingSince: null, failureCount: 0, failureNotifiedAt: null },
    });
  });

  afterAll(async () => {
    await request(app.getHttpServer())
      .put('/admin/whatsapp-ai')
      .set(adminAuth)
      .send({ removeKey: true, provider: 'anthropic', monthlyReplyLimit: 300 });
    await db.superAdminNotification.deleteMany({ where: { type: 'whatsapp_ai.failing' } });
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  const platform = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).put('/admin/whatsapp-ai').set(adminAuth).send(body);
  const probe = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).post('/admin/whatsapp-ai/test').set(adminAuth).send(body);

  async function tenantWithAssistant(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'whatsapp_business', true);
    const tenantId = (await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } })).id;
    seq += 1;
    const phoneNumberId = `4${Date.now()}${seq}`;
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
                        id: `wamid.fix-${Date.now()}-${seq}`,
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
  const superNotices = () =>
    db.superAdminNotification.count({ where: { type: 'whatsapp_ai.failing' } });

  it('la clave guardada no va a otro destino y «Probar» prueba lo escrito', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    // Sin modelo escrito se usa el del proveedor.
    const saved = await request(app.getHttpServer()).get('/admin/whatsapp-ai').set(adminAuth);
    expect(saved.body).toMatchObject({ model: 'gpt-4o-mini', keyLast4: '-123' });

    const moved = await platform({ provider: 'minimax' });
    expect(moved.status).toBe(400);
    expect(moved.body.code).toBe('ai_key_required_for_destination');
    const otherUrl = await platform({
      provider: 'openai_compatible',
      baseUrl: 'https://ia.ejemplo.es/v1',
    });
    expect(otherUrl.body.code).toBe('ai_key_required_for_destination');
    const internal = await platform({
      provider: 'openai_compatible',
      baseUrl: 'https://10.0.0.5/v1',
      apiKey: GOOD_KEY,
    });
    expect(internal.body.code).toBe('ai_base_url_not_allowed');
    await platform({ apiKey: 'corta-123456' }).expect(400);

    // Probar: la clave escrita (mala) falla aunque la guardada sirva.
    expect((await probe({ apiKey: BAD_KEY })).body.ok).toBe(false);
    expect((await probe({})).body.ok).toBe(true);
    const elsewhere = await probe({ provider: 'minimax' });
    expect(elsewhere.body).toMatchObject({ ok: false });
    expect(elsewhere.body.error).toContain('escribe la clave');
    // Respuesta vacía = fallo.
    expect((await probe({ message: 'respuesta cortada' })).body.ok).toBe(false);

    const removed = await platform({ removeKey: true });
    expect(removed.body).toMatchObject({ enabled: false, keyLast4: null });
  });

  it('con el proveedor caído pasa a una persona y avisa al super admin una vez', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: BAD_KEY }).expect(200);
    const t = await tenantWithAssistant('wa-fix-down');

    await t.inbound('¿Cuánto cuesta?', '34600000001');
    await until(
      () => handoffs(t.tenantId),
      (n) => n.length >= 1,
    );
    await t.inbound('¿Hay alguien?', '34600000002');
    const both = await until(
      () => handoffs(t.tenantId),
      (n) => n.length >= 2,
    );
    expect(both[0]!.body).toContain('la IA ha fallado');
    expect(await replies(t.tenantId)).toHaveLength(0);
    const conversations = await db.whatsappConversation.findMany({
      where: { tenantId: t.tenantId },
    });
    expect(conversations.every((c) => !c.assistantEnabled && !c.aiPendingSince)).toBe(true);
    expect(await superNotices()).toBe(1);
    const page = await request(app.getHttpServer()).get('/admin/whatsapp-ai').set(adminAuth);
    expect(page.body.health.failingSince).toBeTruthy();
    expect(page.body.health.lastError).toContain('401');

    // Con clave propia, responde con ella aunque la de la plataforma falle.
    await request(app.getHttpServer())
      .put('/settings/whatsapp/assistant')
      .set(t.auth)
      .send({ ownProvider: 'openai', ownApiKey: GOOD_KEY })
      .expect(200);
    await t.inbound('¿Tenéis de 4 m²?', '34600000003');
    const sent = await until(
      () => replies(t.tenantId),
      (r) => r.length >= 1,
    );
    expect(sent[0]!.aiKeySource).toBe('own');
    expect(await superNotices()).toBe(1);
  });

  it('una respuesta a medias no se envía y su consumo queda registrado', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const t = await tenantWithAssistant('wa-fix-cut');
    await t.inbound('Dame una respuesta cortada');
    await until(
      () => handoffs(t.tenantId),
      (n) => n.length >= 1,
    );
    expect(await replies(t.tenantId)).toHaveLength(0);
    const usage = await db.aiUsageEvent.findMany({ where: { tenantId: t.tenantId } });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ feature: 'whatsapp', outputTokens: 700 });
    const conversation = await db.whatsappConversation.findFirstOrThrow({
      where: { tenantId: t.tenantId },
    });
    expect(conversation.aiCallsCount).toBe(1);
  });

  it('tope de llamadas por conversación: pasa a una persona sin llamar a la IA', async () => {
    const t = await tenantWithAssistant('wa-fix-cap');
    await t.inbound('hola', '34600000004');
    await until(
      () => replies(t.tenantId),
      (r) => r.length >= 1,
    );
    await db.whatsappConversation.updateMany({
      where: { tenantId: t.tenantId },
      data: { aiCallsCount: 60 },
    });
    await t.inbound('otra', '34600000004');
    await until(
      () => handoffs(t.tenantId),
      (n) => n.length >= 1,
    );
    expect(await replies(t.tenantId)).toHaveLength(1);
    expect(await db.aiUsageEvent.count({ where: { tenantId: t.tenantId } })).toBe(1);
  });

  it('límites: vacío sin tope, aviso al 80 %, tope alcanzado y 0 bloqueado', async () => {
    await platform({ monthlyReplyLimit: null }).expect(200);
    const t = await tenantWithAssistant('wa-fix-limit');
    const view = () =>
      request(app.getHttpServer()).get(`/admin/tenants/${t.tenantId}/whatsapp-ai`).set(adminAuth);
    expect((await view()).body.usage.limit).toBeNull();

    await request(app.getHttpServer())
      .put(`/admin/tenants/${t.tenantId}/whatsapp-ai`)
      .set(adminAuth)
      .send({ aiMonthlyLimit: 5 })
      .expect(200);
    const notices = (type: string) =>
      db.notification.findMany({ where: { tenantId: t.tenantId, type } });
    for (let i = 1; i <= 5; i += 1) {
      await t.inbound(`pregunta ${i}`);
      await until(
        () => replies(t.tenantId),
        (r) => r.length >= i,
      );
    }
    const near = await until(
      () => notices('whatsapp.ai_limit_near'),
      (n) => n.length > 0,
    );
    expect(near).toHaveLength(1);
    await t.inbound('una más');
    await t.inbound('y otra');
    await settle();
    expect(await replies(t.tenantId)).toHaveLength(5);
    expect(await notices('whatsapp.ai_unavailable')).toHaveLength(1);

    // 0 = bloqueado: otro motivo, otro aviso (aunque este mes ya hubo uno).
    await request(app.getHttpServer())
      .put(`/admin/tenants/${t.tenantId}/whatsapp-ai`)
      .set(adminAuth)
      .send({ aiMonthlyLimit: 0 })
      .expect(200);
    await t.inbound('¿sigues ahí?');
    const unavailable = await until(
      () => notices('whatsapp.ai_unavailable'),
      (n) => n.length >= 2,
    );
    expect(unavailable).toHaveLength(2);
    await platform({ monthlyReplyLimit: 300 }).expect(200);
  });

  it('dos conversaciones a la vez no se cuelan en la última respuesta', async () => {
    const t = await tenantWithAssistant('wa-fix-race');
    await db.tenant.update({ where: { id: t.tenantId }, data: { whatsappAiMonthlyLimit: 1 } });
    await Promise.all([t.inbound('hola', '34600000005'), t.inbound('hola', '34600000006')]);
    await until(
      () => replies(t.tenantId),
      (r) => r.length >= 1,
    );
    await settle();
    expect(await replies(t.tenantId)).toHaveLength(1);
  });

  it('modo y límite se fijan sin número y no se pierden al desconectarlo', async () => {
    const t = await tenantWithAssistant('wa-fix-keep');
    await request(app.getHttpServer()).delete('/settings/whatsapp').set(t.auth).expect(204);
    const url = `/admin/tenants/${t.tenantId}/whatsapp-ai`;
    const set = await request(app.getHttpServer())
      .put(url)
      .set(adminAuth)
      .send({ aiMode: 'own', aiMonthlyLimit: 0 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ configured: false, hasFeature: true });
    await t.connect();
    const after = await request(app.getHttpServer()).get(url).set(adminAuth);
    expect(after.body).toMatchObject({ configured: true, aiMode: 'own', aiMonthlyLimit: 0 });
    const page = await request(app.getHttpServer()).get('/admin/whatsapp-ai').set(adminAuth);
    expect(page.body.usage.withoutAi).toBeGreaterThanOrEqual(1);
  });

  it('un negocio suspendido no gasta IA', async () => {
    const t = await tenantWithAssistant('wa-fix-susp');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'suspended' } });
    await t.inbound('hola');
    await settle();
    expect(await replies(t.tenantId)).toHaveLength(0);
    expect(await db.aiUsageEvent.count({ where: { tenantId: t.tenantId } })).toBe(0);
  });
});
