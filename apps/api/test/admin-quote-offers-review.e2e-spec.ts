import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AdminQuoteService } from '../src/modules/admin/admin-quote.service';
import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL ?? '';

/**
 * Arreglos del simulador de cuota y de las propuestas (revisión del 2026-12-04):
 * el cálculo único, la vista previa con el tenant, la propuesta que acepta el
 * tenant (decisión 10), los estados y los envíos dobles.
 */
describe('Simulador de cuota y propuestas: arreglos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const PREFIX = 'E2ESIM';
  const ADDON = `e2e-sim-addon-${Date.now()}`;
  let addonId: string;
  let pricesIncludeVat: boolean | null = null;

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const admin = await seedSuperAdmin('simrev');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
    const addon = await db.subscriptionAddon.create({
      data: { slug: ADDON, name: 'Extra simulador', priceMonthly: 10, maxQuantity: 3 },
    });
    addonId = addon.id;
    const settings = await db.platformBillingSettings.findFirst();
    pricesIncludeVat = settings?.pricesIncludeVat ?? null;
  });

  afterAll(async () => {
    const settings = await db.platformBillingSettings.findFirst();
    if (settings && pricesIncludeVat !== null) {
      await db.platformBillingSettings.update({
        where: { id: settings.id },
        data: { pricesIncludeVat },
      });
    }
    await app.close();
    await cleanupTestTenants();
    await db.platformCoupon.deleteMany({ where: { code: { startsWith: PREFIX } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: ADDON } });
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  async function coupon(code: string, data: Record<string, unknown>) {
    return db.platformCoupon.create({
      data: {
        code: `${PREFIX}${code}`,
        discountType: 'percentage',
        discountValue: 10,
        ...data,
      },
    });
  }

  it('la vista previa conoce al tenant (trasteros del Basic) y la propuesta guarda lo mismo', async () => {
    const owner = await registerVerifiedUser(app, 'simbasic');
    await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 30 });
    await setTenantPlan(owner.slug, 'basic');
    const basic = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'basic' } });
    const preview = await http()
      .post('/admin/quote')
      .set(auth)
      .send({ planId: basic.id, tenantId: owner.tenantId })
      .expect(200);
    expect(preview.body.units).toBe(30);
    expect(preview.body.lines.map((l: { label: string }) => l.label)).toContain(
      'Trasteros de más (11 × 1 €)',
    );
    const start = await http()
      .get(`/admin/quote/start?tenantId=${owner.tenantId}`)
      .set(auth)
      .expect(200);
    expect(start.body).toMatchObject({ planId: basic.id, cycle: 'monthly', units: 30 });

    const sent = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: basic.id, followupDays: 0 })
      .expect(201);
    expect(sent.body.quote.total).toBe(preview.body.total);
  });

  it('con precios «+IVA», un cupón fijo descuenta la base y después el IVA (decisión 1)', async () => {
    const settings =
      (await db.platformBillingSettings.findFirst()) ??
      (await db.platformBillingSettings.create({ data: {} }));
    await db.platformBillingSettings.update({
      where: { id: settings.id },
      data: { pricesIncludeVat: false },
    });
    try {
      const starter = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
      await coupon('FIJO20', { discountType: 'fixed', discountValue: 20 });
      const q = await http()
        .post('/admin/quote')
        .set(auth)
        .send({ planId: starter.id, couponCode: `${PREFIX}FIJO20` })
        .expect(200);
      const net = Number(starter.priceMonthly) - 20;
      expect(q.body.total).toBeCloseTo(Math.round(net * 1.21 * 100) / 100, 2);
      expect(q.body.couponMonths).toBeNull();

      // Un % no descuenta los extras (decisión 1), y «primeras N cuotas» lo dice.
      await coupon('TRES', { durationMonths: 3, discountValue: 20 });
      const pct = await http()
        .post('/admin/quote')
        .set(auth)
        .send({
          planId: starter.id,
          couponCode: `${PREFIX}TRES`,
          addons: [{ addonId, quantity: 1 }],
        })
        .expect(200);
      expect(pct.body.couponMonths).toBe(3);
      expect(pct.body.discount).toBeCloseTo(
        Math.round(Number(starter.priceMonthly) * 0.2 * 1.21 * 100) / 100,
        2,
      );
      expect(pct.body.totalAfterCoupon).toBeCloseTo(
        Math.round((Number(starter.priceMonthly) + 10) * 1.21 * 100) / 100,
        2,
      );
    } finally {
      await db.platformBillingSettings.update({
        where: { id: settings.id },
        data: { pricesIncludeVat: settings.pricesIncludeVat },
      });
    }
  });

  it('no cobra lo que el plan incluye y valida lo que no se puede contratar', async () => {
    const pro = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    const ai = await db.subscriptionAddon.findUnique({ where: { slug: 'addon-ai-assistant' } });
    if (ai) {
      const q = await http()
        .post('/admin/quote')
        .set(auth)
        .send({ planId: pro.id, addons: [{ addonId: ai.id, quantity: 1 }] })
        .expect(200);
      expect(q.body.includedAddonIds).toEqual([ai.id]);
      expect(q.body.subtotal).toBeCloseTo(Number(pro.priceMonthly), 2);
    }
    await http()
      .post('/admin/quote')
      .set(auth)
      .send({ planId: pro.id, addons: [{ addonId, quantity: 4 }] })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('addon_max_quantity'));
    const basic = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'basic' } });
    await http()
      .post('/admin/quote')
      .set(auth)
      .send({ planId: basic.id, units: 200 })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('plan_limits_exceeded'));
  });

  it('envío: sin destinatarios no se guarda, el doble envío es 409 y la nueva sustituye a la anterior', async () => {
    const owner = await registerVerifiedUser(app, 'simsend');
    const starter = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    const pro = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    // Sin propietarios verificados ni email de facturación.
    await db.user.updateMany({
      where: { tenantId: owner.tenantId },
      data: { emailVerifiedAt: null },
    });
    await db.tenant.update({ where: { id: owner.tenantId }, data: { billingEmail: null } });
    await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: starter.id, followupDays: 0 })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('no_recipients'));
    expect(await db.platformQuoteOffer.count({ where: { tenantId: owner.tenantId } })).toBe(0);
    await db.user.updateMany({
      where: { tenantId: owner.tenantId },
      data: { emailVerifiedAt: new Date() },
    });

    const [a, b] = await Promise.all([
      http()
        .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
        .set(auth)
        .send({ planId: starter.id, followupDays: 0 }),
      http()
        .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
        .set(auth)
        .send({ planId: starter.id, followupDays: 0 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const first = a.status === 201 ? a.body.offerId : b.body.offerId;

    const second = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: pro.id, followupDays: 0 })
      .expect(201);
    const old = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: first } });
    expect(old.status).toBe('superseded');

    // Un cupón con la propuesta abierta no se borra.
    const c = await coupon('ABIERTA', {});
    await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: pro.id, couponCode: c.code, followupDays: 0 })
      .expect(201);
    await http()
      .delete(`/admin/coupons/${c.id}`)
      .set(auth)
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('coupon_in_offers'));
    expect(second.body.offerId).toBeTruthy();
  });

  it('el tenant acepta la propuesta: plan, ciclo, extras y cupón quedan en la suscripción (decisión 10)', async () => {
    const owner = await registerVerifiedUser(app, 'simaccept');
    const tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const pro = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    const c = await coupon('ACEPTA', { durationMonths: 3, discountValue: 20 });
    const sent = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({
        planId: pro.id,
        cycle: 'yearly',
        couponCode: c.code,
        addons: [{ addonId, quantity: 2 }],
        followupDays: 0,
      })
      .expect(201);

    const open = await http().get('/settings/saas-billing/offers').set(tenantAuth).expect(200);
    expect(open.body).toHaveLength(1);
    expect(open.body[0]).toMatchObject({
      id: sent.body.offerId,
      planId: pro.id,
      cycle: 'yearly',
      couponCode: c.code,
      couponMonths: 3,
    });

    await http()
      .post(`/settings/saas-billing/offers/${sent.body.offerId}/accept`)
      .set(tenantAuth)
      .expect(200);
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.planId).toBe(pro.id);
    expect(sub.billingCycle).toBe('yearly');
    expect(sub.couponId).toBe(c.id);
    const extra = await db.tenantSubscriptionAddon.findUniqueOrThrow({
      where: { tenantId_addonId: { tenantId: owner.tenantId, addonId } },
    });
    expect(extra.quantity).toBe(2);
    expect(Number(extra.priceMonthly)).toBe(10);
    const offer = await db.platformQuoteOffer.findUniqueOrThrow({
      where: { id: sent.body.offerId },
    });
    expect(offer.status).toBe('accepted');

    await http()
      .post(`/settings/saas-billing/offers/${sent.body.offerId}/accept`)
      .set(tenantAuth)
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('offer_not_available'));
  });

  it('M1: si el catálogo ha bajado desde la propuesta, al aceptar se cobra el precio de hoy', async () => {
    const owner = await registerVerifiedUser(app, 'simbaja');
    const tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
    const pro = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'pro' } });
    const proPrice = Number(pro.priceMonthly);
    const addonRow = await db.subscriptionAddon.findUniqueOrThrow({ where: { id: addonId } });
    const sent = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({
        planId: pro.id,
        cycle: 'monthly',
        addons: [{ addonId, quantity: 1 }],
        followupDays: 0,
      })
      .expect(201);
    try {
      // El plan y el extra bajan mientras la propuesta vale.
      await db.subscriptionPlan.update({
        where: { id: pro.id },
        data: { priceMonthly: proPrice - 10 },
      });
      await db.subscriptionAddon.update({ where: { id: addonId }, data: { priceMonthly: 6 } });
      await http()
        .post(`/settings/saas-billing/offers/${sent.body.offerId}/accept`)
        .set(tenantAuth)
        .expect(200);
      const sub = await db.tenantSubscription.findUniqueOrThrow({
        where: { tenantId: owner.tenantId },
      });
      expect(Number(sub.planPriceMonthly)).toBe(proPrice - 10);
      const extra = await db.tenantSubscriptionAddon.findUniqueOrThrow({
        where: { tenantId_addonId: { tenantId: owner.tenantId, addonId } },
      });
      expect(Number(extra.priceMonthly)).toBe(6);
    } finally {
      await db.subscriptionPlan.update({ where: { id: pro.id }, data: { priceMonthly: proPrice } });
      await db.subscriptionAddon.update({
        where: { id: addonId },
        data: { priceMonthly: addonRow.priceMonthly },
      });
    }
  });

  it('solo se acepta sola si contrata exactamente lo propuesto, no con un cobro de lo de siempre (A-M2)', async () => {
    const owner = await registerVerifiedUser(app, 'simexact');
    const starter = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    await setTenantPlan(owner.slug, 'starter');
    const c = await coupon('EXACTO', {});
    const sent = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: starter.id, cycle: 'yearly', couponCode: c.code, followupDays: 0 })
      .expect(201);
    const billing = app.get(BillingSaasService);

    // Sigue en mensual y sin cupón (como cuando paga su mensualidad): no se acepta.
    await billing.acceptQuoteOffers(owner.tenantId);
    expect(
      (await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: sent.body.offerId } })).status,
    ).toBe('sent');

    // Pasa a anual con ese cupón (lo contrata): se acepta.
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { billingCycle: 'yearly', couponId: c.id },
    });
    await billing.acceptQuoteOffers(owner.tenantId);
    expect(
      (await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: sent.body.offerId } })).status,
    ).toBe('accepted');
  });

  it('caducada: no se acepta, el enlace lleva sin cupón y los robots no cuentan como abierta', async () => {
    const owner = await registerVerifiedUser(app, 'simexpire');
    const starter = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    const c = await coupon('CADUCA', {});
    const sent = await http()
      .post(`/admin/tenants/${owner.tenantId}/quote-offers`)
      .set(auth)
      .send({ planId: starter.id, couponCode: c.code, followupDays: 0 })
      .expect(201);
    const quotes = app.get(AdminQuoteService);
    const link = new URL(quotes.trackedUrl(sent.body.offerId));
    const path = `${link.pathname}${link.search}`;

    await http().head(path).expect(302);
    await http().get(path).set('User-Agent', 'Googlebot/2.1').expect(302);
    let row = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: sent.body.offerId } });
    expect(row.openCount).toBe(0);
    const human = await http().get(path).set('User-Agent', 'Mozilla/5.0 (Macintosh)').expect(302);
    expect(human.headers.location).toContain(`coupon=${c.code}`);
    row = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: sent.body.offerId } });
    expect(row.openCount).toBe(1);

    await db.platformQuoteOffer.update({
      where: { id: sent.body.offerId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const after = await http().get(path).set('User-Agent', 'Mozilla/5.0 (Macintosh)').expect(302);
    expect(after.headers.location).not.toContain('coupon=');
    const list = await http()
      .get(`/admin/quote-offers?tenantId=${owner.tenantId}`)
      .set(auth)
      .expect(200);
    expect(list.body.items[0]).toMatchObject({ status: 'expired', expired: true });
    await http()
      .post(`/settings/saas-billing/offers/${sent.body.offerId}/accept`)
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('offer_expired'));
  });
});
