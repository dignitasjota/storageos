import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL ?? '';

/**
 * Lo que cerró la integración de los arreglos de «Catálogo y precios»: la
 * propuesta anual a quien paga por domiciliación (decisión 21), el cupón que
 * nace caducado y el Checkout sin Stripe configurado. Nada sale a Stripe: en
 * tests la clave es la de relleno y el Checkout para antes de llamarlo.
 */
describe('Catálogo y precios: integración (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const PREFIX = 'E2ECATINT';
  let proPriceId: string | null = null;

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('catint');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
    proPriceId =
      (await db.subscriptionPlan.findUnique({ where: { slug: 'pro' } }))?.stripePriceId ?? null;
  });

  afterAll(async () => {
    await db.subscriptionPlan.updateMany({
      where: { slug: 'pro' },
      data: { stripePriceId: proPriceId },
    });
    await app.close();
    await cleanupTestTenants();
    await db.platformCoupon.deleteMany({ where: { code: { startsWith: PREFIX } } });
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  it('un cupón no se crea ya caducado', async () => {
    const res = await http()
      .post('/admin/coupons')
      .set(auth)
      .send({
        code: `${PREFIX}OLD`,
        discountType: 'percentage',
        discountValue: 10,
        isActive: true,
        validUntil: new Date(Date.now() - 86_400_000).toISOString(),
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('coupon_dates_invalid');
  });

  it('propuesta anual a quien paga por domiciliación: 409 con cómo pagar el año (decisión 21)', async () => {
    const owner = await registerVerifiedUser(app, 'catintsepa');
    await setTenantPlan(owner.slug, 'starter');
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { billingMode: 'sepa', status: 'active' },
    });
    const starter = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    expect(Number(starter.priceYearly)).toBeGreaterThan(0);
    await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: starter.id, cycle: 'yearly', followupDays: 0 })
      .expect(201);
    const tenant = { Authorization: `Bearer ${owner.accessToken}` };
    const offers = await http().get('/settings/saas-billing/offers').set(tenant).expect(200);
    expect(offers.body).toHaveLength(1);
    const res = await http()
      .post(`/settings/saas-billing/offers/${offers.body[0].id}/accept`)
      .set(tenant);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('offer_cycle_not_available');
    expect(res.body.message).toMatch(/tarjeta en el momento o por transferencia/);
    expect(res.body.details).toMatchObject({
      billingMode: 'sepa',
      payOptions: ['card_once', 'bank_transfer'],
    });
  });

  it('Checkout sin Stripe configurado: 503 antes de llamar a Stripe', async () => {
    const owner = await registerVerifiedUser(app, 'catintstripe');
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        taxId: 'B12345674',
        billingLegalName: 'Integración Catálogo SL',
        billingAddress: 'Calle Mayor, 1',
        billingCity: 'Valencia',
        billingPostalCode: '46001',
      },
    });
    await db.subscriptionPlan.update({
      where: { slug: 'pro' },
      data: { stripePriceId: 'price_e2e_catint' },
    });
    const pro = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    const res = await http()
      .post('/settings/saas-billing/checkout')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({
        planId: pro.id,
        billingCycle: 'monthly',
        successUrl: 'http://localhost/ok',
        cancelUrl: 'http://localhost/ko',
      });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('payments_not_configured');
  });
});
