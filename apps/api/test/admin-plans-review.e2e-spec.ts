import { PrismaClient } from '@storageos/database';
import { PLAN_FEATURES } from '@storageos/shared';
import request from 'supertest';

import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, uniqueTestIds } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL ?? '';

/** Revisión de «Planes» del panel admin (2026-12-04): los arreglos. */
describe('Planes: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  const SLUG = `e2e-plrev-${Date.now()}`;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('plrev');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await db.subscriptionAddon.deleteMany({ where: { slug: { startsWith: 'e2e-plrev-' } } });
    const plans = await db.subscriptionPlan.findMany({
      where: { slug: { startsWith: 'e2e-plrev-' } },
      select: { id: true },
    });
    await db.catalogPriceHistory.deleteMany({
      where: { itemId: { in: plans.map((p) => p.id) } },
    });
    await db.subscriptionPlan.deleteMany({ where: { slug: { startsWith: 'e2e-plrev-' } } });
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  async function newPlan(suffix: string, body: Record<string, unknown> = {}) {
    const res = await http()
      .post('/subscription-plans')
      .set(auth)
      .send({
        slug: `${SLUG}-${suffix}`,
        name: `Plan ${suffix}`,
        priceMonthly: 121,
        priceYearly: 1210,
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body as { id: string; slug: string };
  }

  /** Un tenant que paga el plan (activo, sin exención), mensual o anual. */
  async function payingTenant(prefix: string, planId: string, billingCycle = 'monthly') {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { planId, status: 'active', billingMode: 'manual', billingCycle },
    });
    return owner;
  }

  it('descripción, doble clic (409), coherencia de precios y límites', async () => {
    const plan = await newPlan('desc', { description: 'Para locales medianos' });
    const list = await http().get('/subscription-plans/admin').set(auth).expect(200);
    expect(list.body.find((p: { id: string }) => p.id === plan.id).description).toBe(
      'Para locales medianos',
    );
    const edited = await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(auth)
      .send({ description: 'Otra' })
      .expect(200);
    expect(edited.body.description).toBe('Otra');

    // Doble clic en «Guardar»: dos altas a la vez, una entra y la otra 409.
    const body = { slug: `${SLUG}-dup`, name: 'Dup', priceMonthly: 10, priceYearly: 0 };
    const [a, b] = await Promise.all([
      http().post('/subscription-plans').set(auth).send(body),
      http().post('/subscription-plans').set(auth).send(body),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((a.status === 409 ? a : b).body.code).toBe('slug_taken');

    const yearlyLow = await http()
      .post('/subscription-plans')
      .set(auth)
      .send({ slug: `${SLUG}-low`, name: 'Low', priceMonthly: 100, priceYearly: 50 });
    expect(yearlyLow.status).toBe(400);
    expect(yearlyLow.body.code).toBe('plan_yearly_below_monthly');

    const included = await http()
      .post('/subscription-plans')
      .set(auth)
      .send({
        slug: `${SLUG}-inc`,
        name: 'Inc',
        priceMonthly: 50,
        priceYearly: 0,
        maxUnits: 10,
        includedUnits: 50,
      });
    expect(included.status).toBe(400);
    expect(included.body.code).toBe('plan_included_over_max');

    // Por trastero: la cuota mínima = incluidos × precio por trastero.
    const unitPrice = Number(
      (await db.subscriptionAddon.findUniqueOrThrow({ where: { slug: 'addon-extra-units' } }))
        .priceMonthly,
    );
    const perUnit = await http()
      .post('/subscription-plans')
      .set(auth)
      .send({
        slug: `${SLUG}-pu`,
        name: 'PU',
        priceMonthly: 25,
        priceYearly: 0,
        maxUnits: 50,
        includedUnits: 19,
      });
    expect(perUnit.status).toBe(400);
    expect(perUnit.body.code).toBe('plan_minimum_mismatch');
    expect(perUnit.body.details.expected).toBe(Math.round(19 * unitPrice * 100) / 100);

    // Basic no se puede desactivar: las cuentas del plan gratuito pasan a él.
    const basic = list.body.find((p: { slug: string }) => p.slug === 'basic');
    const off = await http().delete(`/subscription-plans/${basic.id}`).set(auth);
    expect(off.status).toBe(400);
    expect(off.body.code).toBe('plan_required');
  });

  it('MRR por plan como en Métricas, vista previa con precio congelado y anual en uso', async () => {
    const plan = await newPlan('mrr');
    await payingTenant('plrevm', plan.id, 'monthly');
    await payingTenant('plrevy', plan.id, 'yearly');

    const list = await http().get('/subscription-plans/admin').set(auth).expect(200);
    const row = list.body.find((p: { id: string }) => p.id === plan.id);
    const metrics = await http().get('/admin/metrics').set(auth).expect(200);
    const fromMetrics = (metrics.body.tenantsByPlan as { planSlug: string; mrr: number }[]).find(
      (p) => p.planSlug === plan.slug,
    );
    // Sin IVA: 121/1,21 = 100 al mes y 1.210/12/1,21 = 83,33 al año.
    expect(row).toMatchObject({ tenantCount: 2, payingTenants: 2, mrr: 183.33 });
    expect(fromMetrics?.mrr).toBe(row.mrr);

    const preview = await http()
      .get(`/subscription-plans/admin/${plan.id}/price-preview?priceMonthly=150&priceYearly=1500`)
      .set(auth)
      .expect(200);
    expect(preview.body).toMatchObject({
      payingTenants: 2,
      monthlyPayers: 1,
      yearlyPayers: 1,
      currentMrr: 183.33,
      newMrr: 183.33,
      delta: 0,
      newPriceMonthly: 150,
      newPriceYearly: 1500,
    });

    // Quitar el precio anual con una cuenta anual dentro → 409 con la lista.
    const noYearly = await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(auth)
      .send({ priceYearly: 0 });
    expect(noYearly.status).toBe(409);
    expect(noYearly.body.code).toBe('plan_has_yearly_accounts');
    expect(noYearly.body.details.tenants).toHaveLength(1);

    // El registro de acciones guarda lo que cambió, con el valor de antes.
    await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(auth)
      .send({ maxUsers: 7, name: 'Plan mrr nuevo' })
      .expect(200);
    const log = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.plan.updated', targetId: plan.id },
      orderBy: { occurredAt: 'desc' },
    });
    expect(log?.changes).toMatchObject({
      before: { maxUsers: null, name: 'Plan mrr' },
      after: { maxUsers: 7, name: 'Plan mrr nuevo' },
    });
  });

  it('añadir una función al plan da de baja el extra que ya la daba, con aviso', async () => {
    const plan = await newPlan('feat', { tenantFeatures: ['rent_increases'] });
    const owner = await payingTenant('plrevf', plan.id);
    const addon = await db.subscriptionAddon.create({
      data: {
        slug: `e2e-plrev-sepa-${Date.now()}`,
        name: 'SEPA e2e',
        priceMonthly: 9,
        feature: 'sepa',
      },
    });
    await db.tenantSubscriptionAddon.create({
      data: {
        tenantId: owner.tenantId,
        addonId: addon.id,
        priceMonthly: 9,
        quantity: 1,
        billingMode: 'manual',
      },
    });
    await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(auth)
      .send({ tenantFeatures: ['rent_increases', 'sepa'] })
      .expect(200);
    expect(
      await db.tenantSubscriptionAddon.count({
        where: { tenantId: owner.tenantId, addonId: addon.id },
      }),
    ).toBe(0);
    const notice = await db.notification.findFirst({
      where: { tenantId: owner.tenantId, type: 'billing.addons_removed' },
    });
    expect(notice?.title).toContain('SEPA e2e');
  });

  it('planes de serie: la lista vacía no vale y «Restaurar valores de serie»', async () => {
    const plans = await http().get('/subscription-plans/admin').set(auth).expect(200);
    const pro = plans.body.find((p: { slug: string }) => p.slug === 'pro');
    expect(pro.seeded).toBe(true);

    const empty = await http()
      .patch(`/subscription-plans/${pro.id}`)
      .set(auth)
      .send({ tenantFeatures: [] });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('plan_features_required');

    // El dueño quita «cámaras» y lo restaura después.
    const without = (pro.tenantFeatures as string[]).filter((f) => f !== 'cameras');
    const edited = await http()
      .patch(`/subscription-plans/${pro.id}`)
      .set(auth)
      .send({ tenantFeatures: without })
      .expect(200);
    expect(edited.body.tenantFeatures).not.toContain('cameras');
    const restored = await http()
      .post(`/subscription-plans/${pro.id}/restore-defaults`)
      .set(auth)
      .expect(200);
    expect([...restored.body.tenantFeatures].sort()).toEqual([...PLAN_FEATURES.pro!].sort());
    const row = await db.subscriptionPlan.findUniqueOrThrow({ where: { id: pro.id } });
    expect([...row.seededFeatures].sort()).toEqual([...PLAN_FEATURES.pro!].sort());

    const custom = await newPlan('nonseed');
    const notSeeded = await http()
      .post(`/subscription-plans/${custom.id}/restore-defaults`)
      .set(auth);
    expect(notSeeded.status).toBe(400);
    expect(notSeeded.body.code).toBe('plan_not_seeded');
  });

  it('el Price de Stripe se comprueba contra el plan (sin salir a Stripe)', async () => {
    const plan = await newPlan('stripe');
    const gateway = app.get(StripeGateway);
    const prices = gateway.getClient().prices;
    const retrieve = jest.spyOn(prices, 'retrieve').mockImplementation((async (id: string) => ({
      id,
      active: true,
      currency: 'eur',
      unit_amount: id === 'price_ok' ? 12100 : 7900,
      recurring: { interval: 'month', interval_count: 1 },
    })) as never);
    const configured = jest.spyOn(gateway, 'isConfigured').mockReturnValue(true);
    try {
      const bad = await http()
        .patch(`/subscription-plans/${plan.id}`)
        .set(auth)
        .send({ stripePriceId: 'price_viejo' });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('stripe_price_mismatch');
      await http()
        .patch(`/subscription-plans/${plan.id}`)
        .set(auth)
        .send({ stripePriceId: 'price_ok' })
        .expect(200);
      // Subir el precio sin cambiar el Price: el Price ya no cuadra.
      const stale = await http()
        .patch(`/subscription-plans/${plan.id}`)
        .set(auth)
        .send({ priceMonthly: 130 });
      expect(stale.status).toBe(400);
      expect(stale.body.code).toBe('stripe_price_mismatch');
      expect(retrieve).toHaveBeenCalled();
    } finally {
      retrieve.mockRestore();
      configured.mockRestore();
    }
  });

  it('cambio de plan del admin: anual a un plan sin anual pasa a mensual; la vista previa cuenta los extras de capacidad', async () => {
    const yearlyPlan = await newPlan('cy', { maxUnits: 100 });
    const noYearly = await newPlan('cm', { priceMonthly: 99, priceYearly: 0, maxUnits: 1 });
    const owner = await payingTenant('plrevc', yearlyPlan.id, 'yearly');
    // Un extra de capacidad (+5 trasteros) que se conserva al cambiar.
    const capacity = await db.subscriptionAddon.create({
      data: {
        slug: `e2e-plrev-cap-${Date.now()}`,
        name: 'Cap e2e',
        priceMonthly: 5,
        grantsUnits: 5,
      },
    });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId: owner.tenantId, addonId: capacity.id, priceMonthly: 5, quantity: 1 },
    });
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 3 });

    const preview = await http()
      .get(`/admin/tenants/${owner.tenantId}/change-plan-preview?planSlug=${noYearly.slug}`)
      .set(auth)
      .expect(200);
    // 3 trasteros con máximo 1 + 5 del extra: cabe.
    expect(preview.body.overLimits).toEqual([]);
    expect(preview.body).toMatchObject({ cycle: 'yearly', newCycle: 'monthly' });
    // Hoy: 1.210 al año = 100,83 al mes; el nuevo, 99 al mes.
    expect(preview.body.currentPriceMonthly).toBe(100.83);
    expect(preview.body.newPriceMonthly).toBe(99);

    await http()
      .post(`/admin/tenants/${owner.tenantId}/change-plan`)
      .set(auth)
      .send({ planSlug: noYearly.slug, reason: 'revisión de planes' })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub).toMatchObject({ planId: noYearly.id, billingCycle: 'monthly' });
  });

  it('restaurar un local borrado no se salta el límite de trasteros', async () => {
    const plan = await newPlan('lim', { maxUnits: 2, maxFacilities: 2 });
    const owner = await payingTenant('plrevl', plan.id);
    const a = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });
    const ownerAuth = { Authorization: `Bearer ${owner.accessToken}` };
    await http().delete(`/facilities/${a.facilityId}`).set(ownerAuth).expect(204);
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });
    const restore = await http().post(`/facilities/${a.facilityId}/restore`).set(ownerAuth);
    expect(restore.status).toBe(403);
    expect(restore.body.code).toBe('units_limit_reached');
  });

  it('un plan público nuevo se elige al registrarse; uno oculto lo conserva quien lo tiene', async () => {
    const plan = await newPlan('pub');
    const ids = uniqueTestIds('plrevreg');
    const reg = await http().post('/auth/register').send({
      tenantName: 'Registro plan nuevo',
      tenantSlug: ids.slug,
      fullName: 'Ana',
      email: ids.email,
      password: 'Secret123',
      acceptTerms: true,
      planSlug: plan.slug,
    });
    expect(reg.status).toBe(201);
    const tenant = await db.tenant.findUniqueOrThrow({
      where: { slug: ids.slug },
      include: { subscription: true },
    });
    expect(tenant.subscription?.planId).toBe(plan.id);

    // Plan oculto: su titular puede pasar de mensual a anual (sin Stripe lo
    // gestiona soporte, pero ya no es «plan no disponible»).
    const hidden = await newPlan('hid', { isPublic: false });
    const owner = await payingTenant('plrevh', hidden.id);
    const change = await http()
      .post('/settings/saas-billing/change-plan')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ planId: hidden.id, billingCycle: 'yearly' });
    expect(change.status).toBe(400);
    expect(change.body.code).not.toBe('plan_not_available');
  });
});
