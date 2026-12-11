import request from 'supertest';

import { PlatformAiSettingsService } from '../src/modules/ai/platform-ai-settings.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridMonthStart } from './helpers/madrid-date';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import {
  cleanupTestTenants,
  setTenantFeatureOverride,
  setTenantPlan,
} from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const WA_PACK = 'addon-wa-replies-e2e';
const WEB_PACK = 'addon-web-replies-e2e';

/**
 * Paquetes mensuales de respuestas de IA: amplían el límite de la IA de
 * WhatsApp y del chat con IA de la web (como «IA ampliada» el del asistente),
 * con el límite de WhatsApp por plan. La misma cifra en todas las pantallas.
 */
describe('Paquetes de respuestas de IA (e2e)', () => {
  let app: INestApplication;
  let db: PrismaAdminService;
  let adminAuth: { Authorization: string };
  let waPack: { id: string };
  let webPack: { id: string };
  const GOOD_KEY = 'sk-plataforma-de-prueba-123';
  let seq = 0;
  const http = () => request(app.getHttpServer());
  const UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

  /** Deja la IA de WhatsApp de la plataforma como recién instalada. */
  const reset = async () => {
    await db.superAdminNotification.deleteMany({ where: { type: { startsWith: 'whatsapp_ai.' } } });
    await db.platformWhatsappAiSettings.deleteMany({});
  };
  const dropPacks = async () => {
    await db.tenantSubscriptionAddon.deleteMany({
      where: { addon: { slug: { in: [WA_PACK, WEB_PACK] } } },
    });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: [WA_PACK, WEB_PACK] } } });
  };

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    db = app.get(PrismaAdminService);
    const admin = await seedSuperAdmin('ia-packs');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    adminAuth = { Authorization: `Bearer ${login.body.accessToken}` };
    await reset();
    await dropPacks();
    // Los más baratos del catálogo: son los que se ofrecen.
    waPack = await db.subscriptionAddon.create({
      data: {
        slug: WA_PACK,
        name: 'Respuestas de WhatsApp e2e',
        priceMonthly: 5,
        grantsWhatsappReplies: 3,
      },
    });
    webPack = await db.subscriptionAddon.create({
      data: {
        slug: WEB_PACK,
        name: 'Chat de la web e2e',
        priceMonthly: 4,
        grantsWebChatReplies: 3,
      },
    });
  });

  afterAll(async () => {
    await reset();
    await db.platformAiSettings.updateMany({ data: { webMonthlyLimit: 300 } });
    await app.get(PlatformAiSettingsService).refresh();
    await app.close();
    await cleanupTestTenants();
    await dropPacks();
    await cleanupSuperAdmins();
  });

  const platform = (body: Record<string, unknown>) =>
    http().put('/admin/whatsapp-ai').set(adminAuth).send(body);
  const adminGet = (path: string) => http().get(path).set(adminAuth);
  const tenantLimit = (tenantId: string, aiMonthlyLimit: number | null) =>
    http()
      .put(`/admin/tenants/${tenantId}/whatsapp-ai`)
      .set(adminAuth)
      .send({ aiMonthlyLimit })
      .expect(200);
  const contract = (auth: { Authorization: string }, addonId: string, quantity = 1) =>
    http().post('/settings/saas-billing/addons').set(auth).send({ addonId, quantity });
  const offeredIds = async (auth: { Authorization: string }) => {
    const view = await http().get('/settings/saas-billing/addons').set(auth).expect(200);
    return [...view.body.available, ...view.body.includedInPlan].map((a: { id: string }) => a.id);
  };

  async function tenantWithAssistant(slug: string) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantFeatureOverride(owner.slug, 'whatsapp_business', true);
    seq += 1;
    const phoneNumberId = `7${Date.now()}${seq}`;
    await http()
      .put('/settings/whatsapp')
      .set(auth)
      .send({ phoneNumberId, accessToken: 'EAAG-token-de-prueba-555555', enabled: true })
      .expect(200);
    await http()
      .put('/settings/whatsapp/assistant')
      .set(auth)
      .send({ assistantEnabled: true })
      .expect(200);
    const inbound = (body: string, from = '34655443322') => {
      seq += 1;
      return http()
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
                        id: `wamid.pack-${Date.now()}-${seq}`,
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
    return { auth, tenantId: owner.tenantId, slug: owner.slug, inbound };
  }

  /** Lo que hace el asistente va en segundo plano. */
  async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 0; i < 80 && !ok(value); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      value = await read();
    }
    return value;
  }
  const settle = () => new Promise((r) => setTimeout(r, 700));
  const replies = (tenantId: string) =>
    db.whatsappMessage.findMany({ where: { tenantId, sender: 'assistant' } });
  const notices = (tenantId: string, type: string) =>
    db.notification.findMany({ where: { tenantId, type } });

  /** Manda `n` mensajes y espera la respuesta de cada uno. */
  async function talk(
    t: Awaited<ReturnType<typeof tenantWithAssistant>>,
    n: number,
    from = '34600200001',
  ) {
    const before = (await replies(t.tenantId)).length;
    for (let i = 1; i <= n; i += 1) {
      await t.inbound(`pregunta ${before + i}`, from);
      await until(
        () => replies(t.tenantId),
        (r) => r.length >= before + i,
      );
    }
  }

  /** El límite que dan la tarjeta del negocio, su ficha del admin y la lista de negocios. */
  async function limitEverywhere(t: { tenantId: string; auth: { Authorization: string } }) {
    const [card, sheet, rows] = await Promise.all([
      http().get('/settings/whatsapp/assistant').set(t.auth).expect(200),
      adminGet(`/admin/tenants/${t.tenantId}/whatsapp-ai`).expect(200),
      adminGet('/admin/whatsapp-ai/tenants').expect(200),
    ]);
    const row = rows.body.find((r: { tenantId: string }) => r.tenantId === t.tenantId);
    return {
      card: card.body.usage,
      sheet: sheet.body.usage,
      row,
      limits: [card.body.usage.limit, sheet.body.usage.limit, row.limit],
    };
  }

  it('WhatsApp: el paquete suma al límite, igual en todas las pantallas, y deja de sumar suspendido', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const t = await tenantWithAssistant('pk-wa');
    await tenantLimit(t.tenantId, 2);

    const before = await limitEverywhere(t);
    expect(before.limits).toEqual([2, 2, 2]);
    expect(before.card).toMatchObject({ extra: 0, limitSource: 'tenant' });
    expect(before.card.pack).toMatchObject({
      slug: WA_PACK,
      replies: 3,
      priceMonthly: 5,
      quantity: 0,
      suspended: false,
    });

    // Lo contrata el propio negocio, por el camino de cualquier extra.
    const view = await contract(t.auth, waPack.id).expect(200);
    const owned = view.body.summary.addons.find((a: { slug: string }) => a.slug === WA_PACK);
    expect(owned).toMatchObject({ quantity: 1, suspended: false });

    const withPack = await limitEverywhere(t);
    expect(withPack.limits).toEqual([5, 5, 5]);
    expect(withPack.card).toMatchObject({ extra: 3, limitSource: 'tenant' });
    expect(withPack.card.pack).toMatchObject({ quantity: 1 });
    expect(withPack.row).toMatchObject({ extra: 3, ownLimit: 2, atLimit: false });

    // Responde hasta el límite con paquete (sin él habría parado en 2).
    await talk(t, 5);
    await settle();
    const sent = await replies(t.tenantId);
    expect(sent).toHaveLength(5);
    expect(sent.every((m) => m.aiKeySource === 'platform')).toBe(true);
    // Avisos con el límite de verdad (80 % de 5 = 4) y, ya con el paquete, a soporte.
    const near = await notices(t.tenantId, 'whatsapp.ai_limit_near');
    expect(near).toHaveLength(1);
    expect(near[0]!.body).toContain('4 de 5');
    expect(near[0]!.body).toContain('escribe a soporte');
    expect(near[0]!.link).toBe('/support');
    expect(await notices(t.tenantId, 'whatsapp.ai_unavailable')).toHaveLength(1);

    // La sexta ya no se responde.
    await t.inbound('pregunta 6', '34600200001');
    await settle();
    expect(await replies(t.tenantId)).toHaveLength(5);
    expect((await limitEverywhere(t)).row).toMatchObject({ atLimit: true, platformReplies: 5 });

    // Suspendido por impago: deja de sumar.
    await http()
      .post(`/admin/tenants/${t.tenantId}/addons/${owned.id}/suspend`)
      .set(adminAuth)
      .expect(201);
    const suspended = await limitEverywhere(t);
    expect(suspended.limits).toEqual([2, 2, 2]);
    expect(suspended.card).toMatchObject({ extra: 0 });
    expect(suspended.card.pack).toMatchObject({ suspended: true });

    // Reactivado y con dos unidades: 2 + 2 × 3.
    await http()
      .post(`/admin/tenants/${t.tenantId}/addons/${owned.id}/reactivate`)
      .set(adminAuth)
      .expect(201);
    await http()
      .patch(`/admin/tenants/${t.tenantId}/addons/${owned.id}`)
      .set(adminAuth)
      .send({ quantity: 2 })
      .expect(200);
    const two = await limitEverywhere(t);
    expect(two.limits).toEqual([8, 8, 8]);
    expect(two.card).toMatchObject({ extra: 6 });
    await talk(t, 1);
    expect(await replies(t.tenantId)).toHaveLength(6);

    // Quitado: vuelve a su límite.
    await http()
      .delete(`/admin/tenants/${t.tenantId}/addons/${owned.id}?forgiveDebt=true`)
      .set(adminAuth)
      .expect(200);
    expect((await limitEverywhere(t)).limits).toEqual([2, 2, 2]);
  });

  it('WhatsApp: los avisos del 80 % y del 100 % proponen el paquete y llevan a contratarlo', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const t = await tenantWithAssistant('pk-wa-aviso');
    await tenantLimit(t.tenantId, 5);
    await talk(t, 5, '34600200002');
    await settle();
    const href = `/settings/saas-billing?extra=${WA_PACK}#extras`;
    const near = await notices(t.tenantId, 'whatsapp.ai_limit_near');
    expect(near).toHaveLength(1);
    expect(near[0]!.body).toContain('«Respuestas de WhatsApp e2e» (+3 respuestas al mes)');
    expect(near[0]!.link).toBe(href);
    const reached = await notices(t.tenantId, 'whatsapp.ai_unavailable');
    expect(reached).toHaveLength(1);
    expect(reached[0]!.body).toContain('Puedes ampliarlas con el extra');
    expect(reached[0]!.link).toBe(href);
    // Nada se contrata solo.
    expect(await db.tenantSubscriptionAddon.count({ where: { tenantId: t.tenantId } })).toBe(0);
  });

  it('WhatsApp: límite por plan, y qué pasa con el paquete con 0 y sin tope', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const saved = await platform({ planLimits: { starter: 4 } }).expect(200);
    expect(saved.body).toMatchObject({ monthlyReplyLimit: 300, planLimits: { starter: 4 } });
    await platform({ planLimits: { starter: -1 } }).expect(400);

    // Los negocios recién registrados están en Starter.
    const t = await tenantWithAssistant('pk-wa-plan');
    const byPlan = await limitEverywhere(t);
    expect(byPlan.limits).toEqual([4, 4, 4]);
    expect(byPlan.card).toMatchObject({ limitSource: 'plan' });
    expect(byPlan.row).toMatchObject({ planLimited: true, ownLimit: null });
    // Otro plan: el general.
    await setTenantPlan(t.slug, 'pro');
    const general = await limitEverywhere(t);
    expect(general.limits).toEqual([300, 300, 300]);
    expect(general.card).toMatchObject({ limitSource: 'general' });
    await setTenantPlan(t.slug, 'starter');
    await setTenantFeatureOverride(t.slug, 'whatsapp_business', true);
    // El límite propio manda sobre el del plan.
    await tenantLimit(t.tenantId, 7);
    expect((await limitEverywhere(t)).limits).toEqual([7, 7, 7]);
    await tenantLimit(t.tenantId, null);

    // Plan a 0 = bloqueado: no responde…
    await platform({ planLimits: { starter: 0 } }).expect(200);
    expect((await limitEverywhere(t)).limits).toEqual([0, 0, 0]);
    await t.inbound('hola', '34600200003');
    await settle();
    expect(await replies(t.tenantId)).toHaveLength(0);
    // …salvo con lo que compre en paquetes (lo asigna el super admin).
    await http()
      .post(`/admin/tenants/${t.tenantId}/addons`)
      .set(adminAuth)
      .send({ addonId: waPack.id, quantity: 1 })
      .expect(201);
    const onlyPack = await limitEverywhere(t);
    expect(onlyPack.limits).toEqual([3, 3, 3]);
    expect(onlyPack.card).toMatchObject({ extra: 3, limitSource: 'plan' });
    await talk(t, 1, '34600200003');
    expect(await replies(t.tenantId)).toHaveLength(1);

    // Sin tope: el paquete no cambia nada y no se ofrece.
    await platform({ monthlyReplyLimit: null, planLimits: {} }).expect(200);
    const unlimited = await limitEverywhere(t);
    expect(unlimited.limits).toEqual([null, null, null]);
    expect(unlimited.card).toMatchObject({ extra: 3, pack: null });
    await platform({ monthlyReplyLimit: 300 }).expect(200);
  });

  it('no se contrata sin la función que amplía, ni se ofrece a quien responde con su clave', async () => {
    // Starter sin WhatsApp Business ni asistente IA.
    const owner = await registerVerifiedUser(app, 'pk-sin');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const offered = await offeredIds(auth);
    expect(offered).not.toContain(waPack.id);
    expect(offered).not.toContain(webPack.id);
    const wa = await contract(auth, waPack.id);
    expect(wa.status).toBe(400);
    expect(wa.body.code).toBe('addon_requires_whatsapp_business');
    const web = await contract(auth, webPack.id);
    expect(web.status).toBe(400);
    expect(web.body.code).toBe('addon_requires_ai_assistant');
    // Tampoco se lo puede asignar el super admin.
    const assigned = await http()
      .post(`/admin/tenants/${owner.tenantId}/addons`)
      .set(adminAuth)
      .send({ addonId: waPack.id, quantity: 1 });
    expect(assigned.status).toBe(400);
    expect(assigned.body.code).toBe('addon_requires_whatsapp_business');

    // Con la función se ofrece…
    const t = await tenantWithAssistant('pk-own');
    expect(await offeredIds(t.auth)).toContain(waPack.id);
    // …pero no a quien responde siempre con su propia clave.
    await http()
      .put(`/admin/tenants/${t.tenantId}/whatsapp-ai`)
      .set(adminAuth)
      .send({ aiMode: 'own' })
      .expect(200);
    expect(await offeredIds(t.auth)).not.toContain(waPack.id);
    const card = await http().get('/settings/whatsapp/assistant').set(t.auth).expect(200);
    expect(card.body.usage.pack).toBeNull();
    const own = await contract(t.auth, waPack.id);
    expect(own.status).toBe(400);
    expect(own.body.code).toBe('addon_not_needed_own_key');
  });

  it('chat de la web: el paquete suma a su límite, con la misma cifra en todas partes', async () => {
    const owner = await registerVerifiedUser(app, 'pk-web');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'pro');
    const chat = (visitorId: string, message: string) =>
      http()
        .post(`/public/landing/${owner.slug}/chat`)
        .set('User-Agent', UA)
        .send({ visitorId, message });
    const everywhere = async () => {
      const [card, mine, sheet] = await Promise.all([
        http().get('/web-chat/settings').set(auth).expect(200),
        http().get('/ai/usage').set(auth).expect(200),
        adminGet(`/admin/tenants/${owner.tenantId}/ai-usage`).expect(200),
      ]);
      return {
        card: card.body,
        limits: [card.body.limit, mine.body.webLimit, sheet.body.webLimit],
        extras: [card.body.extra, mine.body.webExtra, sheet.body.webExtra],
      };
    };
    await http()
      .put(`/admin/tenants/${owner.tenantId}/ai-usage`)
      .set(adminAuth)
      .send({ webMonthlyLimit: 2 })
      .expect(200);
    const before = await everywhere();
    expect(before.limits).toEqual([2, 2, 2]);
    expect(before.card.pack).toMatchObject({ slug: WEB_PACK, replies: 3, quantity: 0 });

    const view = await contract(auth, webPack.id).expect(200);
    const owned = view.body.summary.addons.find((a: { slug: string }) => a.slug === WEB_PACK);
    const withPack = await everywhere();
    expect(withPack.limits).toEqual([5, 5, 5]);
    expect(withPack.extras).toEqual([3, 3, 3]);

    const visitor = `v-pack-${Date.now()}`;
    for (let i = 1; i <= 5; i += 1) {
      const res = await chat(visitor, `¿Pregunta ${i}?`).expect(200);
      expect(res.body.limited).toBeNull();
    }
    const sixth = await chat(visitor, '¿Y otra más?').expect(200);
    expect(sixth.body.limited).toBe('tenant');
    expect((await everywhere()).card).toMatchObject({ used: 5, limit: 5 });
    // Avisos con el límite de verdad; ya tiene el paquete: más unidades, a soporte.
    const reached = await until(
      () => notices(owner.tenantId, 'ai.web_chat_limit_reached'),
      (n) => n.length >= 1,
    );
    expect(reached).toHaveLength(1);
    expect(reached[0]!.body).toContain('Ha respondido 5 veces');
    expect(reached[0]!.link).toBe('/support');
    expect(await notices(owner.tenantId, 'ai.web_chat_limit_near')).toHaveLength(1);

    // Suspendido: deja de sumar.
    await http()
      .post(`/admin/tenants/${owner.tenantId}/addons/${owned.id}/suspend`)
      .set(adminAuth)
      .expect(201);
    const suspended = await everywhere();
    expect(suspended.limits).toEqual([2, 2, 2]);
    expect(suspended.extras).toEqual([0, 0, 0]);
    expect(suspended.card.pack).toMatchObject({ suspended: true });

    // Sin paquete, el aviso lo propone y lleva a contratarlo.
    const other = await registerVerifiedUser(app, 'pk-web-aviso');
    await setTenantPlan(other.slug, 'pro');
    await db.tenant.update({ where: { id: other.tenantId }, data: { webChatMonthlyLimit: 2 } });
    const v2 = `v-pack2-${Date.now()}`;
    for (let i = 1; i <= 2; i += 1) {
      await http()
        .post(`/public/landing/${other.slug}/chat`)
        .set('User-Agent', UA)
        .send({ visitorId: v2, message: `¿Pregunta ${i}?` })
        .expect(200);
    }
    const proposed = await until(
      () => notices(other.tenantId, 'ai.web_chat_limit_reached'),
      (n) => n.length >= 1,
    );
    expect(proposed[0]!.body).toContain('«Chat de la web e2e» (+3 respuestas al mes)');
    expect(proposed[0]!.link).toBe(`/settings/saas-billing?extra=${WEB_PACK}#extras`);

    // Con su propia clave siempre, no se le ofrece.
    await db.tenant.update({ where: { id: other.tenantId }, data: { aiMode: 'own' } });
    const ownCard = await http()
      .get('/web-chat/settings')
      .set({ Authorization: `Bearer ${other.accessToken}` })
      .expect(200);
    expect(ownCard.body.pack).toBeNull();
    expect(await offeredIds({ Authorization: `Bearer ${other.accessToken}` })).not.toContain(
      webPack.id,
    );
  });

  it('el margen de WhatsApp cuenta los paquetes y Oportunidades los propone a quien se queda corto', async () => {
    await platform({ enabled: true, provider: 'openai', apiKey: GOOD_KEY }).expect(200);
    const before = (await adminGet('/admin/whatsapp-ai/costs').expect(200)).body;
    expect(before.packs).toMatchObject({ replies: 3 });

    const t = await tenantWithAssistant('pk-margen');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'active' } });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId: t.tenantId, addonId: waPack.id, priceMonthly: 5, quantity: 2 },
    });
    const costs = (await adminGet('/admin/whatsapp-ai/costs').expect(200)).body;
    expect(costs.packs.units).toBe(before.packs.units + 2);
    expect(costs.packs.paying).toBe(before.packs.paying + 1);
    const packRevenue = costs.packs.revenueEur - before.packs.revenueEur;
    expect(packRevenue).toBeGreaterThan(0);
    // Sin IVA, y va sumado en los ingresos y en el margen.
    expect(packRevenue).toBeLessThanOrEqual(10);
    expect(costs.addon.revenueEur - before.addon.revenueEur).toBeCloseTo(packRevenue, 2);
    expect(costs.addon.marginEur).toBeCloseTo(costs.addon.revenueEur - costs.forecastEur, 1);
    const row = (await adminGet('/admin/whatsapp-ai/tenants').expect(200)).body.find(
      (r: { tenantId: string }) => r.tenantId === t.tenantId,
    );
    expect(row).toMatchObject({ limit: 306, extra: 6 });
    expect(row.paysEur).toBeCloseTo(packRevenue, 2);

    // Dos meses seguidos gastando sus respuestas (el pasado y este).
    const short = await tenantWithAssistant('pk-oport');
    await tenantLimit(short.tenantId, 2);
    const conversation = await db.whatsappConversation.create({
      data: { tenantId: short.tenantId, waId: '34600200009' },
    });
    const lastMonth = new Date(madridMonthStart(-1).getTime() + 86_400_000);
    for (const createdAt of [lastMonth, lastMonth, new Date(), new Date()]) {
      await db.whatsappMessage.create({
        data: {
          tenantId: short.tenantId,
          conversationId: conversation.id,
          direction: 'out',
          sender: 'assistant',
          body: 'respuesta',
          status: 'sent',
          aiKeySource: 'platform',
          createdAt,
        },
      });
    }
    // Y lo mismo con el chat de su web.
    const web = await registerVerifiedUser(app, 'pk-oport-web');
    await setTenantPlan(web.slug, 'pro');
    await db.tenant.update({ where: { id: web.tenantId }, data: { webChatMonthlyLimit: 2 } });
    for (const createdAt of [lastMonth, lastMonth, new Date(), new Date()]) {
      await db.aiUsageEvent.create({
        data: {
          tenantId: web.tenantId,
          feature: 'web_chat',
          model: 'claude-haiku-5-5',
          countsAsQuery: true,
          createdAt,
        },
      });
    }

    const opportunities = (await adminGet('/admin/opportunities').expect(200)).body as {
      addonId: string;
      candidates: { tenantId: string; reasons: string[] }[];
    }[];
    const candidate = (addonId: string, tenantId: string) =>
      opportunities
        .find((o) => o.addonId === addonId)
        ?.candidates.find((c) => c.tenantId === tenantId);
    expect(candidate(waPack.id, short.tenantId)?.reasons.join(' ')).toContain(
      'respuestas de la IA de WhatsApp (2) dos meses seguidos',
    );
    expect(candidate(webPack.id, web.tenantId)?.reasons.join(' ')).toContain(
      'respuestas del chat de su web (2) dos meses seguidos',
    );
    // No se le propone el paquete de la otra IA ni a quien ya lo tiene.
    expect(candidate(webPack.id, short.tenantId)).toBeUndefined();
    expect(candidate(waPack.id, t.tenantId)).toBeUndefined();
  });
});
