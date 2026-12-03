import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { fakePlatformPdfBrowser } from './helpers/fake-pdf-browser';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;

const ISSUER = {
  legalName: 'TrasterOS SL',
  taxId: 'B12345674',
  address: 'Calle Mayor 1',
  city: 'Madrid',
  postalCode: '28001',
  country: 'ES',
  taxRate: 21,
  seriesPrefix: 'SAAS',
  pricesIncludeVat: true,
};

/** CIF válido distinto para cada tenant. */
let cifSeq = 5000000 + Math.floor(Math.random() * 900000);
function nextCif(): string {
  const digits = String((cifSeq += 1))
    .padStart(7, '0')
    .slice(-7);
  let sum = 0;
  for (let i = 0; i < 7; i += 1) {
    const d = Number(digits[i]);
    if (i % 2 === 0) {
      const x = d * 2;
      sum += Math.floor(x / 10) + (x % 10);
    } else sum += d;
  }
  return `B${digits}${(10 - (sum % 10)) % 10}`;
}

/**
 * Integración de los arreglos de «Cobros» (03-12): lo que quedaba entre áreas.
 * Cobro de un extra (doble clic, mes cobrado y su periodo), «Cobrado 7 días»
 * de «Hoy» = calendario, factura de un cobro devuelto antes de facturarse,
 * contracargo perdido en Stripe y desglose de la cuota en la factura.
 */
describe('Cobros: integración de los arreglos (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let auth: { Authorization: string };
  const addonSlugs: string[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    fakePlatformPdfBrowser(app);
    const sa = await seedSuperAdmin('cobrosint');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await admin.tenantSubscriptionAddon.deleteMany({
      where: { addon: { slug: { in: addonSlugs } } },
    });
    await admin.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  /** Tenant que ya paga a mano, con el periodo que acaba cuando se diga. */
  async function payingTenant(prefix: string, billingMode = 'manual', periodEndDays = 10) {
    const owner = await registerVerifiedUser(app, prefix);
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    const end = new Date(Date.now() + periodEndDays * DAY);
    const sub = await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode,
        currentPeriodStart: new Date(end.getTime() - 30 * DAY),
        currentPeriodEnd: end,
      },
      include: { plan: true },
    });
    return { tenantId: owner.tenantId, token: owner.accessToken, plan: sub.plan };
  }

  async function addon(tenantId: string, name: string, price: number, nextChargeAt: Date | null) {
    const slug = `e2e-cobros-int-${name.toLowerCase()}-${Date.now()}`;
    addonSlugs.push(slug);
    const a = await admin.subscriptionAddon.create({ data: { slug, name, priceMonthly: price } });
    return admin.tenantSubscriptionAddon.create({
      data: { tenantId, addonId: a.id, priceMonthly: price, billingMode: 'manual', nextChargeAt },
    });
  }

  it('cobrar un extra: un mes por cobro con su periodo, «Extra: X» y el doble clic no cobra otro mes', async () => {
    const { tenantId } = await payingTenant('cobrosint-extra');
    const due = new Date(Date.now() - 40 * DAY);
    const row = await addon(tenantId, 'Camaras', 6, due);

    // Primer mes, con la fecha que veía la bandeja.
    await http()
      .post(`/admin/today/addon-charges/${row.id}/charge`)
      .set(auth)
      .send({ provider: 'bank_transfer', expectedDue: due.toISOString() })
      .expect(201);
    // El mismo clic otra vez (la misma fecha): no cobra el mes siguiente.
    const again = await http()
      .post(`/admin/today/addon-charges/${row.id}/charge`)
      .set(auth)
      .send({ provider: 'bank_transfer', expectedDue: due.toISOString() })
      .expect(409);
    expect(again.body.code).toBe('addon_already_charged');

    // El segundo mes vencido sí es otro cobro (con su fecha nueva).
    const after = await admin.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    await http()
      .post(`/admin/today/addon-charges/${row.id}/charge`)
      .set(auth)
      .send({ provider: 'bank_transfer', expectedDue: after.nextChargeAt!.toISOString() })
      .expect(201);

    const payments = await admin.tenantSubscriptionPayment.findMany({
      where: { tenantId },
      orderBy: { periodStart: 'asc' },
    });
    expect(payments).toHaveLength(2);
    expect(payments.map((p) => p.description)).toEqual(['Extra: Camaras', 'Extra: Camaras']);
    // Cada pago lleva el mes del extra, no el periodo del plan.
    expect(payments[0]!.periodStart!.getTime()).toBe(due.getTime());
    expect(payments[0]!.periodEnd!.getTime()).toBe(after.nextChargeAt!.getTime());
    expect(payments[1]!.periodStart!.getTime()).toBe(after.nextChargeAt!.getTime());

    // «Cobrar ahora» desde la ficha (por adelantado): con la fecha que veía, un
    // segundo clic no cobra también el mes siguiente.
    const ahead = await admin.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    const seen = ahead.nextChargeAt!.toISOString();
    await http()
      .post(`/admin/tenants/${tenantId}/addons/${row.id}/charge-now`)
      .set(auth)
      .send({ provider: 'cash', expectedDue: seen })
      .expect(200);
    const dup = await http()
      .post(`/admin/tenants/${tenantId}/addons/${row.id}/charge-now`)
      .set(auth)
      .send({ provider: 'cash', expectedDue: seen })
      .expect(409);
    expect(dup.body.code).toBe('addon_already_charged');
    // Sin la fecha (cliente antiguo): un cobro en el último minuto también para.
    const old = await http()
      .post(`/admin/tenants/${tenantId}/addons/${row.id}/charge-now`)
      .set(auth)
      .send({ provider: 'cash' })
      .expect(409);
    expect(old.body.code).toBe('addon_already_charged');
    expect(await admin.tenantSubscriptionPayment.count({ where: { tenantId } })).toBe(3);
  });

  it('«Cobrado 7 días» de «Hoy» es lo mismo que el calendario, neto de devoluciones', async () => {
    const { tenantId, plan } = await payingTenant('cobrosint-cobrado');
    await admin.tenantSubscriptionPayment.create({
      data: {
        tenantId,
        provider: 'bank_transfer',
        status: 'partially_refunded',
        amount: 100,
        currency: 'EUR',
        planSlug: plan.slug,
        planName: plan.name,
        paidAt: new Date(Date.now() - 2 * DAY),
        refundedAmount: 30,
        refundedAt: new Date(Date.now() - DAY),
      },
    });
    const today = await http().get('/admin/today?fresh=1').set(auth).expect(200);
    const cal = await http().get('/admin/billing/calendar?pastDays=7').set(auth).expect(200);
    expect(today.body.kpis.collected7d).toBeCloseTo(cal.body.totals.collected, 2);
    // Antes «Hoy» contaba solo los pagos «paid»: este (devuelto en parte) no salía.
    expect(cal.body.totals.collected).toBeGreaterThanOrEqual(70);
  });

  it('un cobro devuelto antes de facturarse se emite con su abono (neto cero)', async () => {
    await http()
      .put('/admin/platform-billing/settings')
      .set(auth)
      .send({ ...ISSUER, enabled: true, ownTenantSlug: '' })
      .expect(200);
    const { tenantId, token, plan } = await payingTenant('cobrosint-devuelto');
    await http()
      .post('/settings/saas-billing/billing-details')
      .set({ Authorization: `Bearer ${token}` })
      .send({
        legalName: 'Devuelto SL',
        taxId: nextCif(),
        address: 'C/ Dos 2',
        city: 'Valencia',
        postalCode: '46001',
      })
      .expect(200);
    const payment = await admin.tenantSubscriptionPayment.create({
      data: {
        tenantId,
        provider: 'stripe',
        status: 'refunded',
        amount: 50,
        currency: 'EUR',
        planSlug: plan.slug,
        planName: plan.name,
        paidAt: new Date(Date.now() - 3 * DAY),
        refundedAmount: 50,
        refundedAt: new Date(Date.now() - DAY),
      },
    });
    const review = await http().get('/admin/platform-invoices/review').set(auth).expect(200);
    const row = (review.body.uninvoiced as { paymentId: string; refundedAmount: number }[]).find(
      (u) => u.paymentId === payment.id,
    );
    expect(row?.refundedAmount).toBe(50);

    await http()
      .post('/admin/platform-invoices/issue')
      .set(auth)
      .send({ paymentId: payment.id })
      .expect(201);
    const invoices = (
      await http().get(`/admin/tenants/${tenantId}/platform-invoices`).set(auth).expect(200)
    ).body as { total: number; invoiceType: string }[];
    expect(invoices.map((i) => i.total).sort((a, b) => a - b)).toEqual([-50, 50]);
    // Emitirla otra vez no abona dos veces.
    await http()
      .post('/admin/platform-invoices/issue')
      .set(auth)
      .send({ paymentId: payment.id })
      .expect(201);
    expect(await admin.platformInvoice.count({ where: { tenantId } })).toBe(2);
  });

  it('la cuota con un extra de SEPA sale desglosada en la factura', async () => {
    const { tenantId, token, plan } = await payingTenant('cobrosint-lineas', 'sepa');
    await http()
      .post('/settings/saas-billing/billing-details')
      .set({ Authorization: `Bearer ${token}` })
      .send({
        legalName: 'Lineas SL',
        taxId: nextCif(),
        address: 'C/ Tres 3',
        city: 'Valencia',
        postalCode: '46001',
      })
      .expect(200);
    await addon(tenantId, 'Automatizaciones', 8, null);
    const amount = Number(plan.priceMonthly) + 8;
    const p = await app.get(BillingSaasService).recordManualPayment({
      tenantId,
      provider: 'sepa',
      amount,
      currency: 'EUR',
      durationMonths: 1,
      description: 'Remesa SEPA plataforma X · E2E-1',
    });
    const inv = await admin.platformInvoice.findUniqueOrThrow({
      where: { paymentId: p.id },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    expect(inv.lines.map((l) => [l.kind, l.description, Number(l.total)])).toEqual([
      ['plan', `Suscripción a TrasterOS, plan ${plan.name}`, Number(plan.priceMonthly)],
      ['addon', 'Automatizaciones', 8],
    ]);
    expect(Number(inv.total)).toBe(amount);
    // La nota del pago nunca es el concepto.
    expect(inv.concept).not.toContain('Remesa');
  });

  it('un contracargo perdido en Stripe no vuelve a «activa» con el siguiente aviso', async () => {
    const { tenantId, plan } = await payingTenant('cobrosint-disputa', 'stripe');
    await admin.tenantSubscription.update({
      where: { tenantId },
      data: { stripeSubscriptionId: `sub_e2e_${tenantId}`, stripeCustomerId: `cus_${tenantId}` },
    });
    const payment = await admin.tenantSubscriptionPayment.create({
      data: {
        tenantId,
        provider: 'stripe',
        status: 'paid',
        amount: Number(plan.priceMonthly),
        currency: 'EUR',
        planSlug: plan.slug,
        planName: plan.name,
        paidAt: new Date(Date.now() - 5 * DAY),
        disputedAt: new Date(Date.now() - DAY),
      },
    });
    const billing = app.get(BillingSaasService);
    await billing.closeSubscriptionDispute(payment.id, true, Number(plan.priceMonthly));
    let sub = await admin.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('past_due');

    await billing.syncSubscriptionFromStripe({
      stripeSubscriptionId: `sub_e2e_${tenantId}`,
      stripeCustomerId: `cus_${tenantId}`,
      tenantIdHint: tenantId,
      status: 'active',
      currentPeriodStart: Math.floor((Date.now() - 5 * DAY) / 1000),
      currentPeriodEnd: Math.floor((Date.now() + 25 * DAY) / 1000),
      cancelAtPeriodEnd: false,
    });
    sub = await admin.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('past_due');

    // Un pago posterior (a mano) sí la deja al día.
    await billing.recordManualPayment({
      tenantId,
      provider: 'bank_transfer',
      amount: Number(plan.priceMonthly),
      currency: 'EUR',
      durationMonths: 1,
      switchToManual: true,
    });
    sub = await admin.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(sub.status).toBe('active');
  });
});
