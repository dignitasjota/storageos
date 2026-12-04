import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AdminTenantsService } from '../src/modules/admin/admin-tenants.service';
import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformRedsysService } from '../src/modules/billing-saas/platform-redsys/platform-redsys.service';
import { SaasCancelRequestService } from '../src/modules/billing-saas/saas-cancel-request.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobros-deuda@storageos.local';
const DAY = 86_400_000;

/**
 * Arreglos de «Cobros» (03-12): una sola definición de la deuda y del ciclo.
 * Cada caso es uno de los fallos graves o medios de la revisión.
 */
describe('Cobros: deuda y ciclo únicos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const addonSlugs: string[] = [];
  const couponCodes: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Cobros',
        role: 'superadmin',
      },
    });
    // Precios con el IVA incluido (lo que cuestan los planes es lo que se cobra).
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
    await db.tenantSubscriptionAddon.deleteMany({ where: { addon: { slug: { in: addonSlugs } } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });

  /** Tenant que ya paga, en pago a mano, con el periodo que se le diga. */
  async function payingTenant(
    prefix: string,
    sub: { periodEnd: Date; status?: 'active' | 'past_due'; billingMode?: string } = {
      periodEnd: new Date(Date.now() + 10 * DAY),
    },
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    const row = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: sub.status ?? 'active',
        billingMode: sub.billingMode ?? 'manual',
        currentPeriodStart: new Date(sub.periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: sub.periodEnd,
      },
      include: { plan: true },
    });
    return { tenantId: owner.tenantId, plan: row.plan, accessToken: owner.accessToken };
  }

  async function addon(tenantId: string, name: string, price: number, nextChargeAt: Date | null) {
    const slug = `e2e-cobros-${name.toLowerCase()}-${Date.now()}`;
    addonSlugs.push(slug);
    const a = await db.subscriptionAddon.create({ data: { slug, name, priceMonthly: price } });
    return db.tenantSubscriptionAddon.create({
      data: { tenantId, addonId: a.id, priceMonthly: price, billingMode: 'manual', nextChargeAt },
    });
  }

  async function receivables() {
    return (await request(app.getHttpServer()).get('/admin/billing/receivables').set(auth()))
      .body as {
      total: number;
      items: {
        tenantId: string;
        kind: string;
        amount: number;
        periods?: number;
        overdue: { periods: number; collecting: string | null; pendingAmount: number } | null;
      }[];
      cancelledWithDebt: { tenantId: string; debt: { amount: number; periods: number } }[];
    };
  }

  it('G1: seis pagos a mano mensuales no lo pasan a «anual»; la deuda es una cuota mensual', async () => {
    const { tenantId, plan } = await payingTenant('cobros-g1', {
      periodEnd: new Date(Date.now() + 5 * DAY),
    });
    const billing = app.get(BillingSaasService);
    for (let i = 1; i <= 7; i++) {
      await billing.recordManualPayment({
        tenantId,
        provider: 'bank_transfer',
        amount: Number(plan.priceMonthly),
        currency: 'EUR',
        durationMonths: 1,
        description: `Pago ${i}`,
      });
    }
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.billingCycle).toBe('monthly');
    // El periodo pagado empieza donde empieza el último pago.
    expect(sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime()).toBeLessThan(
      32 * DAY,
    );
    const account = await request(app.getHttpServer())
      .get(`/admin/tenants/${tenantId}/account`)
      .set(auth())
      .expect(200);
    expect(account.body.cycle).toBe('monthly');
    expect(account.body.nextCharge.total).toBe(Number(plan.priceMonthly));

    // Vence hace 10 días: Cobros pendientes y «En riesgo» dicen lo mismo (1 cuota).
    await db.tenantSubscription.update({
      where: { tenantId },
      data: { status: 'past_due', currentPeriodEnd: new Date(Date.now() - 10 * DAY) },
    });
    const rec = await receivables();
    const row = rec.items.find((i) => i.tenantId === tenantId && i.kind === 'subscription');
    expect(row?.amount).toBe(Number(plan.priceMonthly));
    const atRisk = await app.get(AdminTenantsService).getAtRisk({ applySnooze: false });
    const risk = atRisk.pastDue.find((t) => t.id === tenantId);
    expect(risk?.owedAmount).toBe(Number(plan.priceMonthly));
    expect(risk?.owedPeriods).toBe(1);
  });

  it('G2: cobrar dos meses seguidos del mismo extra registra dos pagos', async () => {
    const { tenantId } = await payingTenant('cobros-g2');
    const row = await addon(tenantId, 'Seguros', 6, new Date(Date.now() - 70 * DAY));
    for (let i = 0; i < 2; i++) {
      await request(app.getHttpServer())
        .post(`/admin/today/addon-charges/${row.id}/charge`)
        .set(auth())
        .send({ provider: 'bank_transfer' })
        .expect((r) => expect([200, 201]).toContain(r.status));
    }
    const payments = await db.tenantSubscriptionPayment.count({
      where: { tenantId, description: 'Extra: Seguros' },
    });
    expect(payments).toBe(2);
  });

  it('G3: al quitar la tarjeta guardada, los extras se cobran desde el fin del periodo pagado', async () => {
    const periodEnd = new Date(Date.now() + 12 * DAY);
    const { tenantId } = await payingTenant('cobros-g3', { periodEnd, billingMode: 'redsys' });
    const row = await addon(tenantId, 'Automatizaciones', 8, new Date(Date.now() - 100 * DAY));
    await app.get(PlatformRedsysService).disableAutoCharge(tenantId);
    const after = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.nextChargeAt?.getTime()).toBe(periodEnd.getTime());
    const rec = await receivables();
    expect(rec.items.some((i) => i.tenantId === tenantId)).toBe(false);
  });

  it('G4: Stripe cancela un anual impagado: el periodo sin cobrar no cuenta y el pago empieza hoy', async () => {
    const { tenantId, plan } = await payingTenant('cobros-g4');
    const start = new Date(Date.now() - 10 * DAY);
    const subId = `sub_g4_${Date.now()}`;
    await db.tenantSubscription.update({
      where: { tenantId },
      data: {
        billingMode: 'stripe',
        billingCycle: 'yearly',
        stripeSubscriptionId: subId,
        stripeCustomerId: `cus_g4_${Date.now()}`,
        status: 'past_due',
        currentPeriodStart: start,
        currentPeriodEnd: new Date(start.getTime() + 365 * DAY),
      },
    });
    const billing = app.get(BillingSaasService);
    await billing.syncSubscriptionFromStripe({
      stripeSubscriptionId: subId,
      stripeCustomerId: 'cus_x',
      tenantIdHint: tenantId,
      status: 'canceled',
      currentPeriodStart: Math.floor(start.getTime() / 1000),
      currentPeriodEnd: Math.floor((start.getTime() + 365 * DAY) / 1000),
      cancelAtPeriodEnd: false,
    });
    const ended = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(ended.status).toBe('expired');
    expect(ended.currentPeriodEnd.getTime()).toBe(start.getTime());
    await billing.recordManualPayment({
      tenantId,
      provider: 'bank_transfer',
      amount: Number(plan.priceMonthly),
      currency: 'EUR',
      durationMonths: 1,
      billingCycle: 'monthly',
    });
    const paid = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(paid.status).toBe('active');
    expect(paid.currentPeriodEnd.getTime() - Date.now()).toBeLessThan(32 * DAY);
  });

  it('G5 y M6: la baja deja la suscripción cancelada y la deuda anotada como baja por impago', async () => {
    // Baja del admin de alguien que debe dos cuotas.
    const a = await payingTenant('cobros-g5', {
      periodEnd: new Date(Date.now() - 40 * DAY),
      status: 'past_due',
    });
    await request(app.getHttpServer())
      .post(`/admin/tenants/${a.tenantId}/cancel`)
      .set(auth())
      .send({ churnReason: 'nonpayment', reason: 'Se va debiendo', effective: 'now' })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const subA = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: a.tenantId } });
    expect(subA.status).toBe('cancelled');
    expect(Number(subA.cancelledDebtAmount)).toBe(Number(a.plan.priceMonthly) * 2);

    // Moroso que pide la baja él mismo.
    const b = await payingTenant('cobros-m6', {
      periodEnd: new Date(Date.now() - 70 * DAY),
      status: 'past_due',
    });
    await db.tenantSubscription.update({
      where: { tenantId: b.tenantId },
      data: { cancelRequestedAt: new Date(Date.now() - 2 * DAY), cancelRequestReason: 'Cierro' },
    });
    await app.get(SaasCancelRequestService).applyDue(new Date());
    const tenantB = await db.tenant.findUniqueOrThrow({ where: { id: b.tenantId } });
    expect(tenantB.status).toBe('cancelled');
    expect(tenantB.churnReason).toBe('nonpayment');
    const subB = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: b.tenantId } });
    expect(subB.cancelledDebtPeriods).toBe(3);

    const rec = await receivables();
    expect(rec.items.some((i) => i.tenantId === a.tenantId || i.tenantId === b.tenantId)).toBe(
      false,
    );
    const ids = rec.cancelledWithDebt.map((c) => c.tenantId);
    expect(ids).toEqual(expect.arrayContaining([a.tenantId, b.tenantId]));
    const account = await request(app.getHttpServer())
      .get(`/admin/tenants/${b.tenantId}/account`)
      .set(auth())
      .expect(200);
    expect(account.body.cancelledDebt.periods).toBe(3);
  });

  it('M4: un extra contratado en la prueba no es deuda', async () => {
    const owner = await registerVerifiedUser(app, 'cobros-m4');
    const slug = `e2e-cobros-trial-${Date.now()}`;
    addonSlugs.push(slug);
    const a = await db.subscriptionAddon.create({
      data: { slug, name: 'En prueba', priceMonthly: 6 },
    });
    await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/addons`)
      .set(auth())
      .send({ addonId: a.id, quantity: 1 })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const row = await db.tenantSubscriptionAddon.findFirstOrThrow({
      where: { tenantId: owner.tenantId, addonId: a.id },
    });
    expect(row.nextChargeAt).toBeNull();
    const rec = await receivables();
    expect(rec.items.some((i) => i.tenantId === owner.tenantId)).toBe(false);
  });

  it('decisión 3: SEPA con el mandato firmado y sin remesa presentada no es impago', async () => {
    const { tenantId } = await payingTenant('cobros-sepa', {
      periodEnd: new Date(Date.now() - 3 * DAY),
      billingMode: 'sepa',
    });
    await db.platformSepaMandate.create({
      data: {
        tenantId,
        reference: `MND-E2E-${Date.now()}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    const rec = await receivables();
    const row = rec.items.find((i) => i.tenantId === tenantId);
    expect(row?.overdue?.collecting).toBe('sepa_awaiting_remittance');
    expect(row?.overdue?.pendingAmount).toBe(0);
  });

  it('menores: cupón de varias cuotas al anular, pago con fecha futura y doble clic', async () => {
    const { tenantId, plan } = await payingTenant('cobros-menor');
    const code = `E2EDEUDA${Date.now()}`;
    couponCodes.push(code);
    const coupon = await db.platformCoupon.create({
      data: {
        code,
        discountType: 'percentage',
        discountValue: 10,
        durationMonths: 6,
        usedCount: 5,
      },
    });
    const billing = app.get(BillingSaasService);
    const payment = await billing.recordManualPayment({
      tenantId,
      provider: 'bank_transfer',
      amount: Number(plan.priceMonthly) * 3,
      currency: 'EUR',
      durationMonths: 3,
      couponCode: code,
    });
    expect(
      (await db.platformCoupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount,
    ).toBe(6);
    await billing.voidManualPayment({ tenantId, paymentId: payment.id, reason: 'Error' });
    // Un canje por tenant (decisión 3): anular el pago no deshace el canje (el
    // cupón sigue asignado); su descuento sale del canje.
    expect(
      (await db.platformCoupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount,
    ).toBe(6);
    const redemption = await db.platformCouponRedemption.findFirstOrThrow({
      where: { couponId: coupon.id, tenantId },
    });
    expect(Number(redemption.discount)).toBe(0);

    await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/manual`)
      .set(auth())
      .send({
        provider: 'cash',
        amount: 10,
        durationMonths: 1,
        paidAt: new Date(Date.now() + 30 * DAY).toISOString(),
      })
      .expect(400);

    const body = {
      provider: 'cash',
      amount: 11,
      durationMonths: 1,
      description: 'Doble clic',
    };
    await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/manual`)
      .set(auth())
      .send(body)
      .expect(201);
    const second = await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/manual`)
      .set(auth())
      .send(body)
      .expect(201);
    expect(second.body.deduplicated).toBe(true);
  });
});
