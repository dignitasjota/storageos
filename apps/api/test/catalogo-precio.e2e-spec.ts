import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { currentMrrByTenant } from '../src/common/saas-metrics';
import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'catalogo-precio@storageos.local';
const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Arreglos de «Catálogo y precios» (04-12), área precio: el cálculo único de
 * la cuota, el cupón asignado a la suscripción (decisiones 1-5), el precio
 * congelado (6) y el ciclo anual solo con precio anual (8).
 */
describe('Catálogo y precios: cálculo único y cupón asignado (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const couponCodes: string[] = [];
  const addonSlugs: string[] = [];
  const planSlugs: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Precio',
        role: 'superadmin',
      },
    });
    const pricing = await db.platformBillingSettings.findFirst();
    if (pricing) {
      await db.platformBillingSettings.update({
        where: { id: pricing.id },
        data: { pricesIncludeVat: true },
      });
    }
    app = await createTestApp();
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await db.tenantSubscriptionAddon.deleteMany({ where: { addon: { slug: { in: addonSlugs } } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.subscriptionPlan.deleteMany({ where: { slug: { in: planSlugs } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function payingTenant(
    prefix: string,
    opts: { periodEnd?: Date; billingMode?: string } = {},
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    const periodEnd = opts.periodEnd ?? new Date(Date.now() + 10 * DAY);
    const row = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: opts.billingMode ?? 'manual',
        currentPeriodStart: new Date(periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: periodEnd,
      },
      include: { plan: true },
    });
    return {
      tenantId: owner.tenantId,
      accessToken: owner.accessToken,
      price: Number(row.plan.priceMonthly),
      yearly: Number(row.plan.priceYearly),
      planId: row.planId,
    };
  }

  async function coupon(data: {
    discountType: 'percentage' | 'fixed';
    discountValue: number;
    durationMonths?: number;
    maxUses?: number;
    oncePerTenant?: boolean;
  }) {
    const code = `E2EPRECIO${couponCodes.length}X${Date.now() % 100000}`;
    couponCodes.push(code);
    const res = await http()
      .post('/admin/coupons')
      .set(auth())
      .send({ code, ...data });
    expect(res.status).toBe(201);
    return res.body as { id: string; code: string };
  }

  const pay = (tenantId: string, body: Record<string, unknown>) =>
    http()
      .post(`/admin/tenants/${tenantId}/saas-payments/manual`)
      .set(auth())
      .send({ provider: 'bank_transfer', currency: 'EUR', ...body });

  const account = async (tenantId: string) =>
    (await http().get(`/admin/tenants/${tenantId}/account`).set(auth()).expect(200)).body as {
      nextCharge: { total: number } | null;
      coupon: { code: string } | null;
    };

  it('G1 y decisiones 3-5: el cupón asignado se conserva desactivado y caducado, no gasta usos al renovar, no se edita y se quita', async () => {
    const t = await payingTenant('precio-g1');
    const c = await coupon({
      discountType: 'percentage',
      discountValue: 50,
      durationMonths: 3,
      maxUses: 1,
    });
    const first = await pay(t.tenantId, {
      amount: t.price,
      durationMonths: 1,
      couponCode: c.code,
    });
    expect(first.status).toBe(201);
    expect(first.body.amount).toBe(r2(t.price / 2));
    expect((await account(t.tenantId)).nextCharge?.total).toBe(r2(t.price / 2));

    // Segunda cuota con el mismo cupón: no gasta otro uso (máx. 1).
    const second = await pay(t.tenantId, {
      amount: t.price,
      durationMonths: 1,
      couponCode: c.code,
    });
    expect(second.status).toBe(201);
    expect(second.body.amount).toBe(r2(t.price / 2));
    const row = await db.platformCoupon.findUniqueOrThrow({ where: { id: c.id } });
    expect(row.usedCount).toBe(1);
    expect(
      await db.platformCouponRedemption.count({ where: { couponId: c.id, tenantId: t.tenantId } }),
    ).toBe(1);

    // Otro tenant: agotado.
    const other = await payingTenant('precio-g1b');
    const exhausted = await pay(other.tenantId, {
      amount: other.price,
      durationMonths: 1,
      couponCode: c.code,
    });
    expect(exhausted.body.code).toBe('coupon_exhausted');

    // Desactivado y caducado: quien lo tiene lo conserva (tercer mes).
    await http()
      .patch(`/admin/coupons/${c.id}`)
      .set(auth())
      .send({ isActive: false, validUntil: new Date(Date.now() - DAY).toISOString() })
      .expect(200);
    expect((await account(t.tenantId)).nextCharge?.total).toBe(r2(t.price / 2));
    // Con canjes, tipo y valor no se editan.
    const locked = await http()
      .patch(`/admin/coupons/${c.id}`)
      .set(auth())
      .send({ discountValue: 80 });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('coupon_locked');
    // El super admin lo quita: la próxima cuota, a precio completo.
    const removed = await http()
      .delete(`/admin/tenants/${t.tenantId}/subscription-coupon`)
      .set(auth())
      .expect(200);
    expect(removed.body).toMatchObject({ removed: true, code: c.code });
    expect((await account(t.tenantId)).nextCharge?.total).toBe(t.price);
  });

  it('M1 y M2: el fijo descuenta por cada mes; en anual, la parte proporcional de los meses', async () => {
    const a = await payingTenant('precio-m1');
    const fixed = await coupon({ discountType: 'fixed', discountValue: 10, durationMonths: 3 });
    const paid = await pay(a.tenantId, {
      amount: a.price * 3,
      durationMonths: 3,
      couponCode: fixed.code,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.discount).toBe(30);
    expect(paid.body.amount).toBe(r2(a.price * 3 - 30));

    const b = await payingTenant('precio-m2');
    const half = await coupon({ discountType: 'percentage', discountValue: 50, durationMonths: 3 });
    const yearly = await pay(b.tenantId, {
      amount: b.yearly,
      durationMonths: 12,
      billingCycle: 'yearly',
      couponCode: half.code,
    });
    expect(yearly.status).toBe(201);
    expect(yearly.body.discount).toBe(r2((b.yearly * 0.5 * 3) / 12));
  });

  it('M8: un cupón que no vale no pasa la cuenta a pago a mano', async () => {
    const t = await payingTenant('precio-m8', { periodEnd: new Date(Date.now() - 5 * DAY) });
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { billingMode: 'stripe', stripeSubscriptionId: `sub_e2e_${Date.now()}` },
    });
    const res = await pay(t.tenantId, {
      amount: t.price,
      durationMonths: 1,
      couponCode: 'NOEXISTE-E2E',
      switchToManual: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('coupon_invalid');
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.billingMode).toBe('stripe');
    expect(sub.stripeSubscriptionId).not.toBeNull();
  });

  it('G3 y decisión 1: el tenant aplica el cupón en Suscripción; descuenta el plan, no los extras', async () => {
    const t = await payingTenant('precio-g3', { billingMode: 'sepa' });
    const slug = `e2e-precio-extra-${Date.now()}`;
    addonSlugs.push(slug);
    const extra = await db.subscriptionAddon.create({
      data: { slug, name: 'Extra e2e', priceMonthly: 18 },
    });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId: t.tenantId, addonId: extra.id, priceMonthly: 18, billingMode: 'manual' },
    });
    const c = await coupon({ discountType: 'percentage', discountValue: 10 });
    const applied = await http()
      .post('/settings/saas-billing/coupon')
      .set({ Authorization: `Bearer ${t.accessToken}` })
      .send({ code: c.code.toLowerCase() });
    expect(applied.status).toBe(200);
    expect(applied.body.coupon).toMatchObject({ code: c.code, months: null });
    expect((await account(t.tenantId)).nextCharge?.total).toBe(r2(t.price * 0.9 + 18));

    // MRR: con el descuento del cupón asignado (sin IVA), solo en el plan.
    const mrr = (await currentMrrByTenant(app.get(PrismaAdminService))).get(t.tenantId);
    expect(mrr?.plan).toBe(r2((t.price / 1.21) * 0.9));
  });

  it('decisión 6: cambiar el precio del plan no cambia el de quien ya lo tiene', async () => {
    const t = await payingTenant('precio-d6');
    const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { id: t.planId } });
    await db.subscriptionPlan.update({
      where: { id: plan.id },
      data: { priceMonthly: Number(plan.priceMonthly) + 10 },
    });
    try {
      expect((await account(t.tenantId)).nextCharge?.total).toBe(t.price);
      const sub = await db.tenantSubscription.findUniqueOrThrow({
        where: { tenantId: t.tenantId },
      });
      expect(Number(sub.planPriceMonthly)).toBe(t.price);
      // Un tenant nuevo nace con el precio de hoy.
      const fresh = await payingTenant('precio-d6b');
      expect(fresh.price).toBe(t.price + 10);
      const freshSub = await db.tenantSubscription.findUniqueOrThrow({
        where: { tenantId: fresh.tenantId },
      });
      expect(Number(freshSub.planPriceMonthly)).toBe(t.price + 10);
    } finally {
      await db.subscriptionPlan.update({
        where: { id: plan.id },
        data: { priceMonthly: plan.priceMonthly },
      });
    }
  });

  it('decisión 14: el precio del trastero de más se congela en la suscripción', async () => {
    const t = await payingTenant('precio-d14');
    const basic = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'basic' } });
    const units = await db.subscriptionAddon.findUniqueOrThrow({
      where: { slug: 'addon-extra-units' },
    });
    const catalog = Number(units.priceMonthly);
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { planId: basic.id },
    });
    // Sin trasteros de más todavía: el precio queda congelado igual.
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(Number(sub.extraUnitPrice)).toBe(catalog);
    await db.subscriptionAddon.update({
      where: { id: units.id },
      data: { priceMonthly: catalog + 2 },
    });
    try {
      // Sube a 11 trasteros de más (la fila del extra con otro precio).
      await db.tenantSubscriptionAddon.create({
        data: {
          tenantId: t.tenantId,
          addonId: units.id,
          priceMonthly: catalog + 2,
          quantity: 11,
          billingMode: 'manual',
        },
      });
      expect((await account(t.tenantId)).nextCharge?.total).toBe(
        r2(Number(basic.priceMonthly) + 11 * catalog),
      );
    } finally {
      await db.tenantSubscriptionAddon.deleteMany({
        where: { tenantId: t.tenantId, addonId: units.id },
      });
      await db.subscriptionAddon.update({
        where: { id: units.id },
        data: { priceMonthly: units.priceMonthly },
      });
    }
  });

  it('decisión 8: sin precio anual no hay ciclo anual', async () => {
    const t = await payingTenant('precio-d8');
    const basic = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'basic' } });
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { planId: basic.id },
    });
    const res = await pay(t.tenantId, {
      amount: 19 * 12,
      durationMonths: 12,
      billingCycle: 'yearly',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('yearly_not_available');
    // Ni a mano en la base de datos: el disparador lo deja mensual.
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { billingCycle: 'yearly' },
    });
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.billingCycle).toBe('monthly');

    // Quitar el precio anual a un plan con cuentas anuales: 409 con la lista.
    const slug = `e2e-precio-anual-${Date.now()}`;
    planSlugs.push(slug);
    const plan = await db.subscriptionPlan.create({
      data: { slug, name: 'Anual e2e', priceMonthly: 50, priceYearly: 500, tenantFeatures: [] },
    });
    const y = await payingTenant('precio-d8b');
    await db.tenantSubscription.update({
      where: { tenantId: y.tenantId },
      data: { planId: plan.id, billingCycle: 'yearly' },
    });
    const blocked = await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(auth())
      .send({ priceYearly: 0 });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('plan_has_yearly_accounts');
    await db.tenantSubscription.update({
      where: { tenantId: y.tenantId },
      data: { planId: t.planId, billingCycle: 'monthly' },
    });
  });

  it('menores: código, fechas, usos por debajo de los canjeados y alta a la vez', async () => {
    const bad = await http()
      .post('/admin/coupons')
      .set(auth())
      .send({ code: 'DOS  PALABRAS', discountType: 'fixed', discountValue: 5 });
    expect(bad.status).toBe(400);
    const dates = await http()
      .post('/admin/coupons')
      .set(auth())
      .send({
        code: `E2EPRECIOFECHAS${Date.now() % 1000}`,
        discountType: 'fixed',
        discountValue: 5,
        validFrom: new Date(Date.now() + 10 * DAY).toISOString(),
        validUntil: new Date(Date.now() + DAY).toISOString(),
      });
    expect(dates.status).toBe(400);

    const code = `E2EPRECIODOBLE${Date.now() % 1000}`;
    couponCodes.push(code);
    const both = await Promise.all(
      [0, 1].map(() =>
        http()
          .post('/admin/coupons')
          .set(auth())
          .send({ code, discountType: 'fixed', discountValue: 5 }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 400]);

    const t = await payingTenant('precio-menor');
    const c = await coupon({ discountType: 'fixed', discountValue: 5 });
    await pay(t.tenantId, { amount: t.price, durationMonths: 1, couponCode: c.code }).expect(201);
    const fewer = await http().patch(`/admin/coupons/${c.id}`).set(auth()).send({ maxUses: 0 });
    expect(fewer.status).toBe(400);
  });

  it('el servicio de cobro a mano aplica el cupón asignado sin volver a validarlo', async () => {
    const t = await payingTenant('precio-svc');
    const c = await coupon({ discountType: 'percentage', discountValue: 20 });
    await http()
      .post(`/admin/tenants/${t.tenantId}/subscription-coupon`)
      .set(auth())
      .send({ code: c.code })
      .expect(200);
    await http().patch(`/admin/coupons/${c.id}`).set(auth()).send({ isActive: false }).expect(200);
    const payment = await app.get(BillingSaasService).recordManualPayment({
      tenantId: t.tenantId,
      provider: 'cash',
      amount: t.price,
      currency: 'EUR',
      durationMonths: 1,
      couponCode: c.code,
    });
    expect(payment.amount).toBe(r2(t.price * 0.8));
  });
});
