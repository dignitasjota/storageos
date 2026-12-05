import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { CatalogPriceChangesService } from '../src/modules/billing-saas/catalog-price-changes.service';
import { SelfPlanChangeService } from '../src/modules/billing-saas/self-plan-change.service';
import { subscriptionDueOf } from '../src/modules/billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridToday } from './helpers/madrid-date';
import { assignPlatformCoupon } from './helpers/platform-coupon';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'catalogo-mejoras-precios@storageos.local';
const DAY = 86_400_000;

function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() - start > ms) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Mejoras de «Catálogo y precios» (04-12), área precios: cambio de plan en
 * autoservicio sin Stripe (mejora 4), cambios de precio con fecha y aviso, e
 * impacto antes de guardar un plan (mejora 5), y el total mensual de
 * Suscripción con el cupón restado.
 */
describe('Catálogo y precios: mejoras de precios (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const planSlugs: string[] = [];
  const addonSlugs: string[] = [];
  const couponCodes: string[] = [];
  const stamp = Date.now().toString(36);

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Precios',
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
    const plans = await db.subscriptionPlan.findMany({
      where: { slug: { in: planSlugs } },
      select: { id: true },
    });
    const addons = await db.subscriptionAddon.findMany({
      where: { slug: { in: addonSlugs } },
      select: { id: true },
    });
    await db.platformPriceChange.deleteMany({
      where: { itemId: { in: [...plans, ...addons].map((p) => p.id) } },
    });
    await cleanupTestTenants();
    await db.tenantSubscriptionAddon.deleteMany({ where: { addon: { slug: { in: addonSlugs } } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.catalogPriceHistory.deleteMany({
      where: { itemId: { in: [...plans, ...addons].map((p) => p.id) } },
    });
    await db.subscriptionPlan.deleteMany({ where: { slug: { in: planSlugs } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${token}` });

  async function newPlan(
    suffix: string,
    body: Record<string, unknown> = {},
  ): Promise<{ id: string; slug: string }> {
    const slug = `e2e-cmp-${stamp}-${suffix}`;
    planSlugs.push(slug);
    const res = await http()
      .post('/subscription-plans')
      .set(admin())
      .send({
        slug,
        name: `Plan ${suffix}`,
        priceMonthly: 100,
        priceYearly: 1000,
        maxUnits: null,
        ...body,
      });
    expect(res.status).toBe(201);
    return res.body;
  }

  /** Un tenant que ya paga el plan a mano, con el periodo pagado por delante. */
  async function payingTenant(
    prefix: string,
    planId: string,
    opts: { billingMode?: string; billingCycle?: string; periodEnd?: Date; stripe?: boolean } = {},
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        planId,
        status: 'active',
        billingMode: opts.billingMode ?? 'manual',
        billingCycle: opts.billingCycle ?? 'monthly',
        currentPeriodStart: new Date(Date.now() - 10 * DAY),
        currentPeriodEnd: opts.periodEnd ?? new Date(Date.now() + 20 * DAY),
        ...(opts.stripe
          ? {
              stripeSubscriptionId: `sub_e2e_${prefix}_${stamp}`,
              stripeCustomerId: `cus_e2e_${prefix}`,
            }
          : {}),
      },
    });
    return { ...owner, auth: { Authorization: `Bearer ${owner.accessToken}` } };
  }

  // ------------------------------------------------------------------ mejora 4

  it('cambio de plan sin Stripe: vista previa, inmediato con el precio desde la siguiente cuota, auditado y con aviso', async () => {
    const from = await newPlan('m4a', { priceMonthly: 50, priceYearly: 500 });
    const to = await newPlan('m4b', { priceMonthly: 80, priceYearly: 800 });
    const t = await payingTenant('cmpm4', from.id);

    const preview = await http()
      .get(`/settings/saas-billing/change-plan/preview?planId=${to.id}&billingCycle=yearly`)
      .set(t.auth)
      .expect(200);
    expect(preview.body.allowed).toBe(true);
    expect(preview.body.via).toBe('manual');
    expect(preview.body.cycle).toBe('yearly');
    expect(preview.body.current.total).toBe(50);
    expect(preview.body.next.total).toBe(800);
    expect(preview.body.effectiveFrom).toBeTruthy();

    const res = await http()
      .post('/settings/saas-billing/change-plan')
      .set(t.auth)
      .send({ planId: to.id, billingCycle: 'yearly' })
      .expect(200);
    expect(res.body.plan.id).toBe(to.id);
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.planId).toBe(to.id);
    expect(sub.billingCycle).toBe('yearly');
    // El precio del plan nuevo, congelado en la suscripción.
    expect(Number(sub.planPriceYearly)).toBe(800);
    const audit = await db.auditLog.findFirst({
      where: { tenantId: t.tenantId, action: 'saas_billing.plan_changed' },
    });
    expect(audit).not.toBeNull();
    const notice = await db.superAdminNotification.findFirst({
      where: { type: 'saas_billing.self_plan_changed', link: { contains: t.tenantId } },
    });
    expect(notice).not.toBeNull();
    await db.superAdminNotification.deleteMany({ where: { id: notice!.id } });
  });

  it('cambio de plan sin Stripe: con deuda no deja (409); anual con domiciliación tampoco; en prueba cambia el plan de la prueba', async () => {
    const from = await newPlan('m4c', { priceMonthly: 40, priceYearly: 400 });
    const to = await newPlan('m4d', { priceMonthly: 60, priceYearly: 600 });
    const debtor = await payingTenant('cmpdebt', from.id, {
      periodEnd: new Date(Date.now() - 5 * DAY),
    });
    const pv = await http()
      .get(`/settings/saas-billing/change-plan/preview?planId=${to.id}`)
      .set(debtor.auth)
      .expect(200);
    expect(pv.body.allowed).toBe(false);
    expect(pv.body.blocked.code).toBe('plan_change_with_debt');
    const blocked = await http()
      .post('/settings/saas-billing/change-plan')
      .set(debtor.auth)
      .send({ planId: to.id });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('plan_change_with_debt');

    const sepa = await payingTenant('cmpsepa', from.id, { billingMode: 'sepa' });
    const yearly = await http()
      .post('/settings/saas-billing/change-plan')
      .set(sepa.auth)
      .send({ planId: to.id, billingCycle: 'yearly' });
    expect(yearly.status).toBe(400);
    expect(yearly.body.code).toBe('yearly_not_with_billing_mode');
    expect(yearly.body.message).toContain('transferencia');

    // En prueba: cambia el plan de la prueba, sin acabarla.
    const trial = await registerVerifiedUser(app, 'cmptrial');
    const auth = { Authorization: `Bearer ${trial.accessToken}` };
    const tp = await http()
      .get(`/settings/saas-billing/change-plan/preview?planId=${to.id}`)
      .set(auth)
      .expect(200);
    expect(tp.body.inTrial).toBe(true);
    expect(tp.body.effectiveFrom).toBeNull();
    await http()
      .post('/settings/saas-billing/change-plan')
      .set(auth)
      .send({ planId: to.id })
      .expect(200);
    const tenant = await db.tenant.findUniqueOrThrow({
      where: { id: trial.tenantId },
      include: { subscription: true },
    });
    expect(tenant.status).toBe('trial');
    expect(tenant.subscription?.status).toBe('trial');
    expect(tenant.subscription?.planId).toBe(to.id);
  });

  it('M6: bajar de plan sin Stripe se programa al final del periodo pagado, se puede anular y lo aplica la tarea diaria', async () => {
    const from = await newPlan('m6a', { priceMonthly: 90, priceYearly: 900 });
    const to = await newPlan('m6b', { priceMonthly: 30, priceYearly: 300 });
    const t = await payingTenant('cmpm6', from.id);
    const before = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });

    const pv = await http()
      .get(`/settings/saas-billing/change-plan/preview?planId=${to.id}`)
      .set(t.auth)
      .expect(200);
    expect(pv.body.allowed).toBe(true);
    expect(pv.body.timing).toBe('scheduled');
    expect(pv.body.appliesAt).toBe(before.currentPeriodEnd.toISOString().slice(0, 10));
    expect(pv.body.current.total).toBe(90);
    expect(pv.body.next.total).toBe(30);

    const res = await http()
      .post('/settings/saas-billing/change-plan')
      .set(t.auth)
      .send({ planId: to.id })
      .expect(200);
    // Conserva su plan hasta el final del periodo pagado.
    expect(res.body.plan.id).toBe(from.id);
    expect(res.body.scheduledPlanChange).toMatchObject({ planId: to.id, cycle: 'monthly' });
    // La próxima cuota (la del periodo que empieza ese día) ya es del plan nuevo.
    const due = await subscriptionDueOf(app.get(PrismaAdminService), t.tenantId);
    expect(due!.nextCharge!.total).toBe(30);
    // Pedirlo otra vez: ya está programado.
    const again = await http()
      .get(`/settings/saas-billing/change-plan/preview?planId=${to.id}`)
      .set(t.auth)
      .expect(200);
    expect(again.body.blocked.code).toBe('plan_change_already_scheduled');

    // Anularlo: se queda en su plan y su cuota.
    const undone = await http()
      .delete('/settings/saas-billing/change-plan/scheduled')
      .set(t.auth)
      .expect(200);
    expect(undone.body.scheduledPlanChange).toBeNull();
    const due2 = await subscriptionDueOf(app.get(PrismaAdminService), t.tenantId);
    expect(due2!.nextCharge!.total).toBe(90);
    await http().delete('/settings/saas-billing/change-plan/scheduled').set(t.auth).expect(400);

    // Programarlo de nuevo y llegar a la fecha: la tarea diaria lo aplica.
    await http()
      .post('/settings/saas-billing/change-plan')
      .set(t.auth)
      .send({ planId: to.id })
      .expect(200);
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { scheduledPlanAt: new Date(Date.now() - 60_000) },
    });
    const run = await app.get(SelfPlanChangeService).applyDue();
    expect(run.applied).toBeGreaterThanOrEqual(1);
    const after = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    expect(after.planId).toBe(to.id);
    expect(Number(after.planPriceMonthly)).toBe(30);
    expect(after.scheduledPlanId).toBeNull();
    const notice = await db.notification.findFirst({
      where: { tenantId: t.tenantId, type: 'billing.plan_changed' },
    });
    expect(notice).not.toBeNull();
    // Subir de plan sigue siendo inmediato.
    const up = await http()
      .post('/settings/saas-billing/change-plan')
      .set(t.auth)
      .send({ planId: from.id })
      .expect(200);
    expect(up.body.plan.id).toBe(from.id);
    expect(up.body.scheduledPlanChange).toBeNull();
  });

  it('M6: un cambio programado que ya no se puede aplicar (plan desactivado) se anula y avisa', async () => {
    const from = await newPlan('m6c', { priceMonthly: 70, priceYearly: 700 });
    const to = await newPlan('m6d', { priceMonthly: 20, priceYearly: 200 });
    const t = await payingTenant('cmpm6b', from.id);
    await http()
      .post('/settings/saas-billing/change-plan')
      .set(t.auth)
      .send({ planId: to.id })
      .expect(200);
    await db.subscriptionPlan.update({ where: { id: to.id }, data: { isActive: false } });
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { scheduledPlanAt: new Date(Date.now() - 60_000) },
    });
    const run = await app.get(SelfPlanChangeService).applyDue();
    expect(run.cancelled).toBeGreaterThanOrEqual(1);
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.planId).toBe(from.id);
    expect(sub.scheduledPlanId).toBeNull();
    const notice = await db.notification.findFirst({
      where: { tenantId: t.tenantId, type: 'billing.plan_change_cancelled' },
    });
    expect(notice?.body).toContain('ya no está disponible');
  });

  // ------------------------------------------------- total mensual con el cupón

  it('Suscripción: el total mensual resta el cupón (solo de la cuota del plan)', async () => {
    const plan = await newPlan('cup', { priceMonthly: 100, priceYearly: 0 });
    const t = await payingTenant('cmpcup', plan.id);
    const code = `CMP${stamp}`.toUpperCase().slice(0, 20);
    couponCodes.push(code);
    const coupon = await db.platformCoupon.create({
      data: { code, discountType: 'percentage', discountValue: 20, isActive: true },
    });
    await assignPlatformCoupon(db, t.tenantId, coupon.id, null);
    const res = await http().get('/settings/saas-billing/addons').set(t.auth).expect(200);
    expect(res.body.summary.effectiveMonthly).toBe(100);
    expect(res.body.summary.coupon).toMatchObject({ code, discountMonthly: 20, endsAt: null });
    expect(res.body.summary.totalMonthly).toBe(80);
  });

  // ------------------------------------------------------------------ mejora 5

  it('cambio de precio con fecha: vista previa, ≥ 30 días, avisos, un solo programado, y la tarea lo aplica (también en Stripe)', async () => {
    const plan = await newPlan('pc', { priceMonthly: 79, priceYearly: 790 });
    const manual = await payingTenant('cmppcm', plan.id);
    const viaStripe = await payingTenant('cmppcs', plan.id, {
      billingMode: 'stripe',
      stripe: true,
    });
    const excluded = await payingTenant('cmppcx', plan.id);
    // Sube el catálogo: las cuentas actuales conservan su precio (decisión 6).
    await http()
      .patch(`/subscription-plans/${plan.id}`)
      .set(admin())
      .send({ priceMonthly: 99, priceYearly: 990 })
      .expect(200);

    const preview = await http()
      .post('/admin/catalog/price-changes/preview')
      .set(admin())
      .send({ kind: 'plan', itemId: plan.id })
      .expect(200);
    expect(preview.body.targets).toHaveLength(3);
    expect(preview.body.stripeCount).toBe(1);
    expect(preview.body.newPriceMonthly).toBe(99);
    // 79 y 99 al mes con IVA incluido (21 %): 65,29 → 81,82 por cuenta.
    expect(preview.body.mrrBefore).toBeCloseTo(3 * 65.29, 1);
    expect(preview.body.mrrAfter).toBeCloseTo(3 * 81.82, 1);
    const today = madridToday();
    expect(preview.body.earliestDate).toBe(addDays(today, 30));

    const tooSoon = await http()
      .post('/admin/catalog/price-changes')
      .set(admin())
      .send({ kind: 'plan', itemId: plan.id, effectiveDate: addDays(today, 10) });
    expect(tooSoon.status).toBe(400);
    expect(tooSoon.body.code).toBe('price_change_too_soon');

    const effective = addDays(today, 31);
    const scheduled = await http()
      .post('/admin/catalog/price-changes')
      .set(admin())
      .send({
        kind: 'plan',
        itemId: plan.id,
        effectiveDate: effective,
        excludedTenantIds: [excluded.tenantId],
      })
      .expect(201);
    expect(scheduled.body.targetsCount).toBe(2);
    const again = await http()
      .post('/admin/catalog/price-changes')
      .set(admin())
      .send({ kind: 'plan', itemId: plan.id, effectiveDate: effective });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('price_change_exists');

    // Los avisos salen solos (correo y aviso en el panel).
    const detail = await until(
      () =>
        http()
          .get(`/admin/catalog/price-changes/${scheduled.body.id}`)
          .set(admin())
          .then((r) => r.body),
      (b) => b.notices.sent === 2,
    );
    expect(detail.notices.sent).toBe(2);
    const inPanel = await db.notification.findFirst({
      where: { tenantId: manual.tenantId, type: 'billing.price_change' },
    });
    expect(inPanel?.body).toContain('99,00');

    // Antes de la fecha no se aplica.
    const svc = app.get(CatalogPriceChangesService);
    const early = await svc.applyDue(new Date());
    expect(early.changes).toBe(0);

    // Stripe simulado.
    const gateway = app.get(StripeGateway);
    const stripe = gateway.getClient();
    const configured = jest.spyOn(gateway, 'isConfigured').mockReturnValue(true);
    const retrieve = jest.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async () => ({
      items: {
        data: [{ id: 'si_plan', metadata: {}, price: { id: 'price_old', product: 'prod_plan' } }],
      },
    })) as never);
    const update = jest
      .spyOn(stripe.subscriptions, 'update')
      .mockImplementation((async () => ({})) as never);
    try {
      const res = await svc.applyDue(new Date(`${effective}T12:00:00Z`));
      expect(res.changes).toBeGreaterThanOrEqual(1);
      expect(update).toHaveBeenCalledWith(
        `sub_e2e_cmppcs_${stamp}`,
        expect.objectContaining({ proration_behavior: 'none' }),
      );
    } finally {
      configured.mockRestore();
      retrieve.mockRestore();
      update.mockRestore();
    }
    const subs = await db.tenantSubscription.findMany({
      where: { tenantId: { in: [manual.tenantId, viaStripe.tenantId, excluded.tenantId] } },
    });
    const price = (id: string) => Number(subs.find((s) => s.tenantId === id)!.planPriceMonthly);
    expect(price(manual.tenantId)).toBe(99);
    expect(price(viaStripe.tenantId)).toBe(99);
    expect(price(excluded.tenantId)).toBe(79);
    const done = await http()
      .get(`/admin/catalog/price-changes/${scheduled.body.id}`)
      .set(admin())
      .expect(200);
    expect(done.body.status).toBe('applied');
    expect(done.body.result).toMatchObject({ applied: 2, stripeFailed: 0 });
    expect(
      done.body.targets.find((x: { tenantId: string }) => x.tenantId === viaStripe.tenantId)
        .stripeStatus,
    ).toBe('updated');
  });

  it('cambio de precio de un extra y anulación con aviso', async () => {
    const slug = `e2e-cmp-${stamp}-addon`;
    addonSlugs.push(slug);
    const addon = await db.subscriptionAddon.create({
      data: { slug, name: 'Extra de prueba', priceMonthly: 10, isActive: true },
    });
    const plan = await newPlan('pca');
    const t = await payingTenant('cmppca', plan.id);
    const row = await db.tenantSubscriptionAddon.create({
      data: { tenantId: t.tenantId, addonId: addon.id, priceMonthly: 10, quantity: 2 },
    });
    await db.subscriptionAddon.update({ where: { id: addon.id }, data: { priceMonthly: 12 } });
    const preview = await http()
      .post('/admin/catalog/price-changes/preview')
      .set(admin())
      .send({ kind: 'addon', itemId: addon.id })
      .expect(200);
    expect(preview.body.targets).toHaveLength(1);
    expect(preview.body.targets[0]).toMatchObject({
      quantity: 2,
      currentMonthly: 10,
      newMonthly: 12,
    });

    const effective = addDays(madridToday(), 40);
    const first = await http()
      .post('/admin/catalog/price-changes')
      .set(admin())
      .send({ kind: 'addon', itemId: addon.id, effectiveDate: effective })
      .expect(201);
    await until(
      () => db.platformPriceChangeTarget.findFirst({ where: { priceChangeId: first.body.id } }),
      (x) => x?.noticeStatus === 'sent',
    );
    // Anular: estado y aviso de anulación al que ya estaba avisado.
    const cancelled = await http()
      .post(`/admin/catalog/price-changes/${first.body.id}/cancel`)
      .set(admin())
      .expect(200);
    expect(cancelled.body.status).toBe('cancelled');
    const cancelNotice = await db.notification.findFirst({
      where: { tenantId: t.tenantId, type: 'billing.price_change_cancelled' },
    });
    expect(cancelNotice).not.toBeNull();
    await http()
      .post(`/admin/catalog/price-changes/${first.body.id}/cancel`)
      .set(admin())
      .expect(409);

    // Otro programado se aplica a la fila del extra.
    const second = await http()
      .post('/admin/catalog/price-changes')
      .set(admin())
      .send({ kind: 'addon', itemId: addon.id, effectiveDate: effective })
      .expect(201);
    await app.get(CatalogPriceChangesService).applyDue(new Date(`${effective}T12:00:00Z`));
    const after = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(Number(after.priceMonthly)).toBe(12);
    const list = await http()
      .get(`/admin/catalog/price-changes?kind=addon&itemId=${addon.id}`)
      .set(admin())
      .expect(200);
    expect(list.body.map((c: { status: string }) => c.status).sort()).toEqual([
      'applied',
      'cancelled',
    ]);
    expect(second.body.id).toBeTruthy();
  });

  it('impacto antes de guardar un plan: funciones quitadas que se usan, extras que pasan a incluidos y límites que bajan', async () => {
    const plan = await newPlan('imp', { tenantFeatures: ['custom_domain'], maxUsers: 5 });
    const t = await payingTenant('cmpimp', plan.id);
    // Usa el dominio propio (la señal de Adopción).
    await db.tenant.update({
      where: { id: t.tenantId },
      data: { customDomain: `cmp-${stamp}.example.com`, customDomainVerifiedAt: new Date() },
    });
    const slug = `e2e-cmp-${stamp}-ins`;
    addonSlugs.push(slug);
    const addon = await db.subscriptionAddon.create({
      data: {
        slug,
        name: 'Seguros (extra)',
        priceMonthly: 6,
        feature: 'insurance',
        isActive: true,
      },
    });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId: t.tenantId, addonId: addon.id, priceMonthly: 6, quantity: 1 },
    });
    const res = await http()
      .post(`/admin/plans/${plan.id}/impact`)
      .set(admin())
      .send({ tenantFeatures: ['insurance'], maxUsers: 0 })
      .expect(200);
    expect(res.body.tenants).toBe(1);
    expect(res.body.removedFeatures).toEqual([
      expect.objectContaining({
        feature: 'custom_domain',
        tenants: [{ id: t.tenantId, name: expect.any(String) }],
      }),
    ]);
    expect(res.body.addonsIncluded).toEqual([
      expect.objectContaining({
        addonId: addon.id,
        tenants: [expect.objectContaining({ id: t.tenantId })],
      }),
    ]);
    expect(res.body.overLimits).toEqual([
      expect.objectContaining({
        resource: 'users',
        limit: 0,
        tenants: [expect.objectContaining({ used: 1 })],
      }),
    ]);
  });
});
