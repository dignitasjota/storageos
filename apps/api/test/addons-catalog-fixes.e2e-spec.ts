import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { SaasAddonsService } from '../src/modules/billing-saas/saas-addons.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const ADMIN_EMAIL = 'admin-addons-fix@storageos.local';
const DAY = 86_400_000;
const SLUGS = {
  web: 'e2e-afix-web',
  tiers: 'e2e-afix-tiers',
  seoAdv: 'e2e-afix-seoadv',
  seoLocal: 'e2e-afix-seolocal',
  ai: 'e2e-afix-ai',
  basicOnly: 'e2e-afix-basic',
  auto: 'e2e-afix-auto',
};

/**
 * Revisión del catálogo (2026-12-04), área de extras: los graves y medios de
 * `2-addons.md` y la decisión 9 (la deuda de un extra no se borra).
 */
describe('Extras: arreglos de la revisión del catálogo (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const ids: Record<keyof typeof SLUGS, string> = {} as Record<keyof typeof SLUGS, string>;
  const admin = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin extras',
        role: 'superadmin',
      },
    });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: Object.values(SLUGS) } } });
    const mk = async (
      key: keyof typeof SLUGS,
      data: Partial<Parameters<typeof db.subscriptionAddon.create>[0]['data']>,
    ) => {
      const a = await db.subscriptionAddon.create({
        data: { slug: SLUGS[key], name: `Extra ${key}`, priceMonthly: 10, ...data },
      });
      ids[key] = a.id;
    };
    await mk('web', { feature: 'web_premium', priceMonthly: 18 });
    await mk('tiers', { priceTiers: [{ minQuantity: 5, unitPrice: 8 }] });
    await mk('seoAdv', { feature: 'seo_advanced', priceMonthly: 199 });
    await mk('seoLocal', { feature: 'local_seo', priceMonthly: 12 });
    await mk('ai', { grantsAiQueries: 500, priceMonthly: 15 });
    await mk('basicOnly', { grantsUsers: 1, planSlugs: ['basic'] });
    await mk('auto', { feature: 'automations', priceMonthly: 8 });
    app = await createTestApp();
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await app.close();
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: Object.values(SLUGS) } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  /** Tenant activo que paga a mano el plan. */
  async function payingTenant(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null },
    });
    // Salió de la prueba hace tiempo (lo pone un disparador al pasar a activo).
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active', currentPeriodEnd: new Date(Date.now() + 20 * DAY) },
    });
    return owner;
  }

  function assign(tenantId: string, addonId: string, quantity = 1) {
    return request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/addons`)
      .set(admin())
      .send({ addonId, quantity });
  }

  async function summary(tenantId: string) {
    const r = await request(app.getHttpServer())
      .get(`/admin/tenants/${tenantId}/billing-summary`)
      .set(admin());
    return r.body as {
      addons: {
        id: string;
        addonId: string;
        priceMonthly: number;
        suspended: boolean;
        cancelled?: boolean;
        pendingAmount?: number;
        pendingPeriods?: number;
      }[];
    };
  }

  it('G1: un extra contratado en la prueba se empieza a cobrar al cambiarle el plan el admin', async () => {
    const owner = await registerVerifiedUser(app, 'afix-g1-plan');
    await assign(owner.tenantId, ids.web).expect(201);
    const before = await db.tenantSubscriptionAddon.findFirstOrThrow({
      where: { tenantId: owner.tenantId, addonId: ids.web },
    });
    expect(before.nextChargeAt).toBeNull();
    await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/change-plan`)
      .set(admin())
      .send({ planSlug: 'pro', reason: 'Sale de la prueba' })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const after = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.nextChargeAt).not.toBeNull();
  });

  it('G1 + M1: de solo lectura a Stripe, los extras se cobran desde el periodo pagado', async () => {
    const owner = await registerVerifiedUser(app, 'afix-g1-stripe');
    const t = owner.tenantId;
    await db.tenant.update({ where: { id: t }, data: { status: 'active', trialEndsAt: null } });
    await db.tenantSubscription.update({ where: { tenantId: t }, data: { status: 'expired' } });
    // Uno contratado en el solo lectura (sin fecha) y otro de antes (fecha vieja).
    const noDate = await db.tenantSubscriptionAddon.create({
      data: { tenantId: t, addonId: ids.web, priceMonthly: 18, nextChargeAt: null },
    });
    const old = await db.tenantSubscriptionAddon.create({
      data: {
        tenantId: t,
        addonId: ids.tiers,
        priceMonthly: 10,
        nextChargeAt: new Date(Date.now() - 100 * DAY),
      },
    });
    const now = Math.floor(Date.now() / 1000);
    await app.get(BillingSaasService).syncSubscriptionFromStripe({
      stripeSubscriptionId: `sub_afix_${Date.now()}`,
      stripeCustomerId: `cus_afix_${Date.now()}`,
      tenantIdHint: t,
      status: 'active',
      currentPeriodStart: now - 60,
      currentPeriodEnd: now + 30 * 86_400,
      cancelAtPeriodEnd: false,
    });
    const a = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: noDate.id } });
    const b = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: old.id } });
    expect(a.nextChargeAt).not.toBeNull();
    // No debe los meses del solo lectura.
    expect(b.nextChargeAt!.getTime()).toBeGreaterThan(Date.now() - 5 * DAY);
  });

  it('decisión 9: suspender y reactivar conserva la deuda; «Cobrar» la salda y reactiva', async () => {
    const owner = await payingTenant('afix-d9-susp');
    const t = owner.tenantId;
    await assign(t, ids.tiers).expect(201);
    const row = await db.tenantSubscriptionAddon.findFirstOrThrow({
      where: { tenantId: t, addonId: ids.tiers },
    });
    // Tres meses sin cobrar.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { nextChargeAt: new Date(Date.now() - 75 * DAY) },
    });
    expect((await summary(t)).addons[0]!.pendingAmount).toBe(30);
    await request(app.getHttpServer())
      .post(`/admin/tenants/${t}/addons/${row.id}/suspend`)
      .set(admin())
      .expect(201);
    const suspended = (await summary(t)).addons[0]!;
    expect(suspended.suspended).toBe(true);
    expect(suspended.pendingAmount).toBe(30);
    // Con un extra suspendido por impago no abre pruebas de otros extras.
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await request(app.getHttpServer())
      .post(`/settings/saas-billing/addons/${ids.seoLocal}/trial`)
      .set(auth)
      .expect(409);
    // Cobrar un mes: sigue debiendo dos.
    await request(app.getHttpServer())
      .post(`/admin/tenants/${t}/addons/${row.id}/charge-now`)
      .set(admin())
      .send({ provider: 'bank_transfer' })
      .expect(200);
    expect((await summary(t)).addons[0]!.pendingAmount).toBe(20);
    // Reactivar: conserva los dos y suma el mes de hoy.
    await request(app.getHttpServer())
      .post(`/admin/tenants/${t}/addons/${row.id}/reactivate`)
      .set(admin())
      .expect(201);
    const back = (await summary(t)).addons[0]!;
    expect(back.suspended).toBe(false);
    expect(back.pendingPeriods).toBeGreaterThanOrEqual(2);
  });

  it('M3: con el extra suspendido por impago no hay prueba gratis de ese extra', async () => {
    const owner = await payingTenant('afix-m3');
    const t = owner.tenantId;
    await assign(t, ids.web).expect(201);
    const row = await db.tenantSubscriptionAddon.findFirstOrThrow({
      where: { tenantId: t, addonId: ids.web },
    });
    await request(app.getHttpServer())
      .post(`/admin/tenants/${t}/addons/${row.id}/suspend`)
      .set(admin())
      .expect(201);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const res = await request(app.getHttpServer())
      .post(`/settings/saas-billing/addons/${ids.web}/trial`)
      .set(auth);
    expect([400, 409]).toContain(res.status);
    const admTrial = await request(app.getHttpServer())
      .post(`/admin/tenants/${t}/addon-trials/${ids.web}`)
      .set(admin())
      .send({ days: 7 });
    expect(admTrial.status).toBe(400);
    expect(admTrial.body.code).toBe('addon_suspended');
  });

  it('decisión 9: cancelar con meses sin pagar deja la deuda; se condona a mano', async () => {
    const owner = await payingTenant('afix-d9-cancel');
    const t = owner.tenantId;
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await assign(t, ids.tiers).expect(201);
    const row = await db.tenantSubscriptionAddon.findFirstOrThrow({
      where: { tenantId: t, addonId: ids.tiers },
    });
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: {
        nextChargeAt: new Date(Date.now() - 45 * DAY),
        createdAt: new Date(Date.now() - 45 * DAY),
      },
    });
    // El tenant lo cancela: la baja es al acabar el mes empezado (mejora 6) y
    // lo que debe sigue anotado.
    await request(app.getHttpServer())
      .delete(`/settings/saas-billing/addons/${row.id}`)
      .set(auth)
      .expect(200);
    const scheduled = (await summary(t)).addons.find((a) => a.id === row.id)!;
    expect(scheduled.cancelled).toBe(false);
    expect(scheduled.cancelAt).toBeTruthy();
    expect(scheduled.pendingAmount).toBe(20);
    // Llega el día sin pagar: no se borra, queda cancelado con su deuda.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { cancelAt: new Date(Date.now() - 1000) },
    });
    await app.get(SaasAddonsService, { strict: false }).applyScheduledCancellations();
    const kept = (await summary(t)).addons.find((a) => a.id === row.id)!;
    expect(kept.cancelled).toBe(true);
    expect(kept.pendingAmount).toBe(20);
    // No lo puede volver a contratar hasta pagarlo.
    const again = await request(app.getHttpServer())
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.tiers });
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('addon_suspended');
    // Sigue en Cobros pendientes.
    const receivables = await request(app.getHttpServer())
      .get('/admin/billing/receivables')
      .set(admin());
    expect(JSON.stringify(receivables.body)).toContain(row.id);
    // Quitarlo sin condonar: 400; condonándolo, fuera.
    await request(app.getHttpServer())
      .delete(`/admin/tenants/${t}/addons/${row.id}`)
      .set(admin())
      .expect(400);
    await request(app.getHttpServer())
      .delete(`/admin/tenants/${t}/addons/${row.id}?forgiveDebt=true`)
      .set(admin())
      .expect(200);
    expect(await db.tenantSubscriptionAddon.count({ where: { id: row.id } })).toBe(0);
  });

  it('decisión 9 / M6: en SEPA, cancelar un extra que no entró en ningún cargo debe el mes', async () => {
    const owner = await payingTenant('afix-m6');
    const t = owner.tenantId;
    await db.tenantSubscription.update({ where: { tenantId: t }, data: { billingMode: 'sepa' } });
    const row = await db.tenantSubscriptionAddon.create({
      data: {
        tenantId: t,
        addonId: ids.tiers,
        priceMonthly: 10,
        nextChargeAt: null,
        createdAt: new Date(Date.now() - 10 * DAY),
      },
    });
    await request(app.getHttpServer())
      .delete(`/admin/tenants/${t}/addons/${row.id}`)
      .set(admin())
      .expect(200);
    const kept = (await summary(t)).addons.find((a) => a.id === row.id)!;
    expect(kept.cancelled).toBe(true);
    expect(kept.pendingAmount).toBe(10);
    // Recién contratado (menos de un día) y sin cobros: se quita sin deuda.
    const fresh = await db.tenantSubscriptionAddon.create({
      data: { tenantId: t, addonId: ids.web, priceMonthly: 18, nextChargeAt: null },
    });
    await request(app.getHttpServer())
      .delete(`/admin/tenants/${t}/addons/${fresh.id}`)
      .set(admin())
      .expect(200);
    expect(await db.tenantSubscriptionAddon.count({ where: { id: fresh.id } })).toBe(0);
  });

  it('M9 y menor 1: los tramos se aplican al cambiar la cantidad; reasignar → 409', async () => {
    const owner = await payingTenant('afix-m9');
    const t = owner.tenantId;
    await assign(t, ids.tiers).expect(201);
    const row = (await summary(t)).addons.find((a) => a.addonId === ids.tiers)!;
    expect(row.priceMonthly).toBe(10);
    // La pantalla reenvía el precio que tenía: el servidor aplica el tramo.
    await request(app.getHttpServer())
      .patch(`/admin/tenants/${t}/addons/${row.id}`)
      .set(admin())
      .send({ quantity: 10, priceMonthly: 10 })
      .expect(200);
    expect((await summary(t)).addons.find((a) => a.id === row.id)!.priceMonthly).toBe(8);
    // Reasignarlo pisaba el precio y la nota: ahora 409.
    const re = await assign(t, ids.tiers, 1);
    expect(re.status).toBe(409);
    expect((await summary(t)).addons.find((a) => a.id === row.id)!.priceMonthly).toBe(8);
  });

  it('M5: con SEO Avanzado no se ofrece ni se cobra SEO local; contratarlo da de baja SEO local', async () => {
    const owner = await payingTenant('afix-m5');
    const t = owner.tenantId;
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await assign(t, ids.seoLocal).expect(201);
    await assign(t, ids.seoAdv).expect(201);
    const view = await request(app.getHttpServer()).get('/settings/saas-billing/addons').set(auth);
    const ownedIds = view.body.summary.addons.map((a: { addonId: string }) => a.addonId);
    expect(ownedIds).toContain(ids.seoAdv);
    expect(ownedIds).not.toContain(ids.seoLocal);
    expect(view.body.available.map((a: { id: string }) => a.id)).not.toContain(ids.seoLocal);
    const res = await request(app.getHttpServer())
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.seoLocal });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('addon_included_in_plan');
  });

  it('menor 2 / en vivo M6: el admin no asigna lo que ya incluye el plan ni IA ampliada sin asistente', async () => {
    const owner = await payingTenant('afix-m2');
    const t = owner.tenantId;
    await setTenantPlan(owner.slug, 'starter'); // Starter incluye automatizaciones
    const included = await assign(t, ids.auto);
    expect(included.status).toBe(400);
    expect(included.body.code).toBe('addon_included_in_plan');
    const ai = await assign(t, ids.ai);
    expect(ai.status).toBe(400);
    expect(ai.body.code).toBe('addon_requires_ai_assistant');
  });

  it('menor 17: una oportunidad no propone un extra que no admite su plan', async () => {
    const owner = await payingTenant('afix-m17');
    const res = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/addon-offers`)
      .set(admin())
      .send({ addonId: ids.basicOnly });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('addon_not_for_plan');
  });
});
