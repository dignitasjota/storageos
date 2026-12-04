import { PrismaClient } from '@storageos/database';
import StripeSDK from 'stripe';
import request from 'supertest';

import { QuoteOfferWatchService } from '../src/modules/admin/quote-offer-watch.service';
import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const DAY = 86_400_000;
const STAMP = Date.now() % 1_000_000;

/**
 * Mejoras de «Catálogo y precios» (04-12), área cupones: cupón asignado
 * gestionable (mejora 2), propuestas que avisan cuando dejan de valer y
 * aprobación desde el simulador (mejora 3), informe de comisiones y pantalla
 * de cupones (mejora 7).
 */
describe('Catálogo y precios: mejoras de cupones, propuestas y comisiones (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superAuth: Record<string, string>;
  let superId: string;
  let supportAuth: Record<string, string>;
  const couponCodes: string[] = [];
  const planSlugs: string[] = [];
  const stripe = new StripeSDK('sk_test_dummy');

  async function login(email: string, password: string) {
    const res = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email, password });
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    const pricing = await db.platformBillingSettings.findFirst();
    if (pricing) {
      await db.platformBillingSettings.update({
        where: { id: pricing.id },
        data: { pricesIncludeVat: true },
      });
    }
    app = await createTestApp();
    const sa = await seedSuperAdmin('cupmej-super');
    superId = sa.id;
    superAuth = await login(sa.email, sa.password);
    const sup = await seedSuperAdmin('cupmej-support');
    await db.superAdmin.update({ where: { email: sup.email }, data: { role: 'support' } });
    supportAuth = await login(sup.email, sup.password);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await db.platformQuoteOffer.deleteMany({ where: { plan: { slug: { in: planSlugs } } } });
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.subscriptionPlan.deleteMany({ where: { slug: { in: planSlugs } } });
    await db.$disconnect();
    await cleanupSuperAdmins();
  });

  const http = () => request(app.getHttpServer());

  async function payingTenant(prefix: string) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    const periodEnd = new Date(Date.now() + 10 * DAY);
    const sub = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: 'manual',
        currentPeriodStart: new Date(periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: periodEnd,
      },
      include: { plan: true },
    });
    return {
      tenantId: owner.tenantId,
      tenantAuth: { Authorization: `Bearer ${owner.accessToken}` },
      price: Number(sub.planPriceMonthly ?? sub.plan.priceMonthly),
      planId: sub.planId,
    };
  }

  async function coupon(data: Record<string, unknown>) {
    const code = `CUPMEJ${couponCodes.length}X${STAMP}`;
    couponCodes.push(code);
    const res = await http()
      .post('/admin/coupons')
      .set(superAuth)
      .send({ code, ...data });
    expect(res.status).toBe(201);
    return res.body as { id: string; code: string };
  }

  async function plan(price: number) {
    const slug = `cupmej-${planSlugs.length}-${STAMP}`;
    planSlugs.push(slug);
    return db.subscriptionPlan.create({
      data: {
        slug,
        name: `Plan ${slug}`,
        priceMonthly: price,
        priceYearly: price * 10,
        isActive: true,
        isPublic: true,
      },
    });
  }

  it('mejora 2: el super admin ve lo que pagará, asigna, ve quién lo tiene y lo quita; el tenant lo aplica con vista previa', async () => {
    const t = await payingTenant('cupmej-asig');
    const c = await coupon({ discountType: 'percentage', discountValue: 20, durationMonths: 3 });

    // Vista previa: la cuota del plan sin y con el cupón (decisión 1).
    const preview = await http()
      .get(`/admin/tenants/${t.tenantId}/subscription-coupon/preview?code=${c.code.toLowerCase()}`)
      .set(superAuth)
      .expect(200);
    expect(preview.body).toMatchObject({
      code: c.code,
      months: 3,
      before: t.price,
      replaces: null,
      alreadyAssigned: false,
    });
    expect(preview.body.after).toBeCloseTo(t.price * 0.8, 2);

    // Un código que no existe dice por qué.
    await http()
      .get(`/admin/tenants/${t.tenantId}/subscription-coupon/preview?code=NOEXISTE${STAMP}`)
      .set(superAuth)
      .expect(400);
    // El rol soporte ve la vista previa pero no asigna.
    await http()
      .get(`/admin/tenants/${t.tenantId}/subscription-coupon/preview?code=${c.code}`)
      .set(supportAuth)
      .expect(200);
    await http()
      .post(`/admin/tenants/${t.tenantId}/subscription-coupon`)
      .set(supportAuth)
      .send({ code: c.code })
      .expect(403);

    await http()
      .post(`/admin/tenants/${t.tenantId}/subscription-coupon`)
      .set(superAuth)
      .send({ code: c.code })
      .expect(200);

    // «Tenants que lo tienen» con lo que le descuenta al mes y cómo se canjeó.
    const holders = await http().get(`/admin/coupons/${c.id}/tenants`).set(superAuth).expect(200);
    expect(holders.body.items).toHaveLength(1);
    expect(holders.body.items[0]).toMatchObject({
      tenantId: t.tenantId,
      months: 3,
      finished: false,
      source: 'admin',
      billingMode: 'manual',
    });
    expect(holders.body.items[0].monthlyDiscount).toBeGreaterThan(0);
    const list = await http().get('/admin/coupons').set(superAuth).expect(200);
    const row = (list.body as { id: string; assignedTenants: number; results: unknown }[]).find(
      (x) => x.id === c.id,
    );
    expect(row?.assignedTenants).toBe(1);
    expect(row?.results).toMatchObject({ tenants: 1, captured: 1, ended: 0 });

    // El tenant ve lo que pagará con otro cupón antes de aplicarlo y lo aplica:
    // sustituye al que tenía (un cupón por suscripción).
    const other = await coupon({ discountType: 'fixed', discountValue: 5 });
    const own = await http()
      .get(`/settings/saas-billing/coupon/preview?code=${other.code}`)
      .set(t.tenantAuth)
      .expect(200);
    expect(own.body).toMatchObject({ replaces: c.code, before: t.price, after: t.price - 5 });
    await http().get('/settings/saas-billing/coupon/preview?code=x').set(t.tenantAuth).expect(400);
    await http()
      .post('/settings/saas-billing/coupon')
      .set(t.tenantAuth)
      .send({ code: other.code })
      .expect(200);
    const redemption = await db.platformCouponRedemption.findFirstOrThrow({
      where: { couponId: other.id, tenantId: t.tenantId },
    });
    expect(redemption.source).toBe('self');
    // Del primero ya no le queda descuento: cuenta como «acabado».
    const first = await http().get(`/admin/coupons/${c.id}/redemptions`).set(superAuth).expect(200);
    expect(first.body.items[0].source).toBe('admin');
    expect(first.body.results).toMatchObject({ tenants: 1, ended: 1, stillPaying: 1 });

    // Quitarlo desde la lista deja de descontar.
    await http()
      .delete(`/admin/tenants/${t.tenantId}/subscription-coupon`)
      .set(superAuth)
      .expect(200);
    const after = await http().get(`/admin/coupons/${other.id}/tenants`).set(superAuth).expect(200);
    expect(after.body.items).toHaveLength(0);
  });

  it('mejora 7: los usos llevan sus cobros con la vía y el resultado del cupón (captados, acabados, siguen pagando)', async () => {
    const t = await payingTenant('cupmej-usos');
    const c = await coupon({ discountType: 'percentage', discountValue: 50, durationMonths: 1 });
    await http()
      .post(`/admin/tenants/${t.tenantId}/saas-payments/manual`)
      .set(superAuth)
      .send({
        provider: 'bank_transfer',
        currency: 'EUR',
        amount: t.price,
        durationMonths: 1,
        couponCode: c.code,
      })
      .expect(201);
    const uses = await http().get(`/admin/coupons/${c.id}/redemptions`).set(superAuth).expect(200);
    expect(uses.body.items[0]).toMatchObject({ tenantId: t.tenantId, source: 'manual' });
    expect(uses.body.payments).toHaveLength(1);
    expect(uses.body.payments[0]).toMatchObject({
      tenantId: t.tenantId,
      provider: 'bank_transfer',
      reversed: false,
    });
    expect(uses.body.payments[0].discount).toBeCloseTo(t.price / 2, 2);
    // Recién canjeado y pagado con él: captado, aún con descuento.
    expect(uses.body.results).toMatchObject({ tenants: 1, captured: 1, ended: 0 });
    expect(uses.body.results.discountTotal).toBeCloseTo(t.price / 2, 2);

    // Su mes de descuento ya pasó: acabado y sigue pagando.
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { couponStartsAt: new Date(Date.now() - 70 * DAY) },
    });
    const later = await http().get(`/admin/coupons/${c.id}/redemptions`).set(superAuth).expect(200);
    expect(later.body.results).toMatchObject({ ended: 1, stillPaying: 1, retentionPct: 100 });
    // Si se da de baja, ya no cuenta como que sigue pagando.
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'cancelled' } });
    const gone = await http().get(`/admin/coupons/${c.id}/redemptions`).set(superAuth).expect(200);
    expect(gone.body.results).toMatchObject({ ended: 1, stillPaying: 0, retentionPct: 0 });
  });

  it('mejora 3: una propuesta abierta que deja de valer se marca, se avisa una vez y el tenant no la puede aceptar', async () => {
    const t = await payingTenant('cupmej-inval');
    const p = await plan(60);
    const c = await coupon({ discountType: 'percentage', discountValue: 10 });
    const sent = await http()
      .post(`/admin/tenants/${t.tenantId}/quote-offers`)
      .set(superAuth)
      .send({ planId: p.id, couponCode: c.code, followupDays: 0 })
      .expect(201);
    const offerId = sent.body.offerId as string;
    const snap = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: offerId } });
    expect((snap.snapshot as { catalog?: unknown }).catalog).toMatchObject({
      planPriceMonthly: 60,
      planPublic: true,
    });

    // Se desactiva el cupón: la propuesta ya no se puede aceptar.
    await http()
      .patch(`/admin/coupons/${c.id}`)
      .set(superAuth)
      .send({ isActive: false })
      .expect(200);
    const admin = await http()
      .get(`/admin/quote-offers?tenantId=${t.tenantId}`)
      .set(superAuth)
      .expect(200);
    const row = (
      admin.body.items as { id: string; invalidReason: string; invalidLabel: string }[]
    ).find((o) => o.id === offerId);
    expect(row).toMatchObject({ invalidReason: 'coupon_inactive' });
    expect(row?.invalidLabel).toMatch(/desactivado/);
    const mine = await http().get('/settings/saas-billing/offers').set(t.tenantAuth).expect(200);
    expect(mine.body[0].unavailable).toMatch(/desactivado/);

    // La tarea avisa una sola vez al tenant y a quien la envió.
    const watch = app.get(QuoteOfferWatchService);
    await watch.run();
    await watch.run();
    const offer = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: offerId } });
    expect(offer.invalidNotifiedAt).not.toBeNull();
    const mails = await db.tenantLifecycleEmail.count({
      where: { tenantId: t.tenantId, type: `quote_offer_notice:invalid:${offerId}` },
    });
    expect(mails).toBe(1);
    const notes = await db.superAdminNotification.count({
      where: {
        type: 'quote_offer.invalid',
        recipientId: superId,
        title: { contains: 'ya no vale' },
      },
    });
    expect(notes).toBeGreaterThanOrEqual(1);

    // Si el cupón se reactiva, vuelve a valer.
    await http()
      .patch(`/admin/coupons/${c.id}`)
      .set(superAuth)
      .send({ isActive: true })
      .expect(200);
    const again = await http().get('/settings/saas-billing/offers').set(t.tenantAuth).expect(200);
    expect(again.body[0].unavailable).toBeNull();
  });

  it('mejora 3: un cambio de precio del catálogo avisa a quien la envió; las del super admin se recuerdan antes de caducar', async () => {
    const t = await payingTenant('cupmej-cat');
    const p = await plan(70);
    const sent = await http()
      .post(`/admin/tenants/${t.tenantId}/quote-offers`)
      .set(superAuth)
      .send({ planId: p.id, followupDays: 0 })
      .expect(201);
    const offerId = sent.body.offerId as string;
    await db.subscriptionPlan.update({ where: { id: p.id }, data: { priceMonthly: 60 } });
    // Caduca en dos días: toca recordarla.
    await db.platformQuoteOffer.update({
      where: { id: offerId },
      data: { expiresAt: new Date(Date.now() + 2 * DAY) },
    });
    const watch = app.get(QuoteOfferWatchService);
    const r = await watch.run();
    expect(r.changed).toBeGreaterThanOrEqual(1);
    expect(r.reminders).toBeGreaterThanOrEqual(1);
    const offer = await db.platformQuoteOffer.findUniqueOrThrow({ where: { id: offerId } });
    expect(offer.changedNotifiedAt).not.toBeNull();
    expect(offer.reminderSentAt).not.toBeNull();
    // Precio cambiado: aviso a quien la envió (más barato hoy: «envíale otra»).
    const note = await db.superAdminNotification.findFirst({
      where: { type: 'quote_offer.catalog_changed', recipientId: superId },
      orderBy: { createdAt: 'desc' },
    });
    expect(note?.body).toMatch(/70,00\s€ → 60,00\s€/);
    expect(note?.body).toMatch(/más barato/);
    expect(
      await db.tenantLifecycleEmail.count({
        where: { tenantId: t.tenantId, type: `quote_offer_notice:reminder:${offerId}` },
      }),
    ).toBe(1);
    // Sigue valiendo (al aceptarla se respeta el precio de la foto).
    const mine = await http().get('/settings/saas-billing/offers').set(t.tenantAuth).expect(200);
    expect(mine.body[0]).toMatchObject({ id: offerId, unavailable: null });
  });

  it('mejora 3: soporte pide enviar la propuesta del simulador y sale al aprobarla', async () => {
    const t = await payingTenant('cupmej-aprob');
    const p = await plan(55);
    // Soporte no la envía directamente…
    await http()
      .post(`/admin/tenants/${t.tenantId}/quote-offers`)
      .set(supportAuth)
      .send({ planId: p.id, followupDays: 0 })
      .expect(403);
    // …un cupón que no vale se rechaza ya al pedirla…
    await http()
      .post('/admin/approvals')
      .set(supportAuth)
      .send({
        tenantId: t.tenantId,
        reason: 'Le interesa el plan',
        request: {
          action: 'send_quote_offer',
          payload: { planId: p.id, couponCode: `NADA${STAMP}`, followupDays: 0 },
        },
      })
      .expect(400);
    // …y la pide.
    const created = await http()
      .post('/admin/approvals')
      .set(supportAuth)
      .send({
        tenantId: t.tenantId,
        reason: 'Le interesa el plan',
        request: {
          action: 'send_quote_offer',
          payload: { planId: p.id, followupDays: 0, message: 'Hola' },
        },
      })
      .expect(201);
    expect(created.body.summary).toMatch(new RegExp(`Plan ${p.name} mensual`));
    expect(await db.platformQuoteOffer.count({ where: { tenantId: t.tenantId } })).toBe(0);
    const approved = await http()
      .post(`/admin/approvals/${created.body.id}/approve`)
      .set(superAuth)
      .send({})
      .expect(200);
    expect(approved.body).toMatchObject({ status: 'approved', error: null });
    const offer = await db.platformQuoteOffer.findFirstOrThrow({ where: { tenantId: t.tenantId } });
    expect(offer).toMatchObject({ planId: p.id, status: 'sent', superAdminId: superId });
  });

  it('mejora 7: informe de comisiones neto con lo cobrado, % efectivo, tenant por mes, CSV y `application_fee.refunded`', async () => {
    const owner = await registerVerifiedUser(app, 'cupmej-fee');
    const account = `acct_cupmej_${STAMP}`;
    const intent = `pi_cupmej_${STAMP}`;
    await db.payment.create({
      data: {
        tenantId: owner.tenantId,
        amount: 100,
        currency: 'EUR',
        status: 'succeeded',
        methodType: 'card',
        gateway: 'stripe',
        stripeAccountId: account,
        gatewayPaymentId: intent,
        applicationFeeAmount: 2.5,
        paidAt: new Date(),
      },
    });
    const report = await http()
      .get('/admin/payment-settings/fee-report?months=1')
      .set(superAuth)
      .expect(200);
    const mineRow = (
      report.body.tenants as { tenantId: string; fee: number; collected: number; byMonth: object }[]
    ).find((x) => x.tenantId === owner.tenantId);
    expect(mineRow).toMatchObject({ fee: 2.5, collected: 100, effectivePct: 2.5 });
    expect(Object.values(mineRow!.byMonth)).toEqual([2.5]);
    expect(report.body.months[0].collected).toBeGreaterThanOrEqual(100);
    expect(report.body.months[0].effectivePct).not.toBeNull();

    // Stripe avisa de que se devolvió 1 € de la comisión (desde su panel).
    const charge = `ch_cupmej_${STAMP}`;
    const gateway = app.get(StripeGateway);
    const spy = jest
      .spyOn(gateway.getClient().charges, 'retrieve')
      .mockResolvedValue({ id: charge, payment_intent: intent } as never);
    const send = async (refunded: number, n: number) => {
      const payload = JSON.stringify({
        id: `evt_cupmej_${STAMP}_${n}`,
        object: 'event',
        type: 'application_fee.refunded',
        data: {
          object: {
            id: `fee_cupmej_${STAMP}`,
            object: 'application_fee',
            amount: 250,
            amount_refunded: refunded,
            charge,
            account,
          },
        },
      });
      const header = stripe.webhooks.generateTestHeaderString({
        payload,
        secret: process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_dummy',
      });
      await http()
        .post('/webhooks/stripe')
        .set('stripe-signature', header)
        .set('content-type', 'application/json')
        .send(payload)
        .expect(200);
    };
    await send(100, 1);
    // Un aviso antiguo (con menos devuelto) no lo baja.
    await send(50, 2);
    spy.mockRestore();
    const payment = await db.payment.findFirstOrThrow({ where: { gatewayPaymentId: intent } });
    expect(Number(payment.applicationFeeRefunded)).toBe(1);
    const net = await http()
      .get('/admin/payment-settings/fee-report?months=1')
      .set(superAuth)
      .expect(200);
    const after = (net.body.tenants as { tenantId: string; fee: number }[]).find(
      (x) => x.tenantId === owner.tenantId,
    );
    expect(after?.fee).toBe(1.5);

    const csv = await http()
      .get('/admin/payment-settings/fee-report.csv?months=1')
      .set(superAuth)
      .expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/Mes;Tenant;Cobrado con tarjeta/);
    expect(csv.text).toMatch(/;100;1,5;1,5/);
    expect(csv.text).toMatch(/;TOTAL;/);
  });
});
