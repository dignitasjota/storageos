import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformRenewalNoticeService } from '../src/modules/billing-saas/platform-renewal-notice.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobros-mejoras@storageos.local';
const DAY = 86_400_000;

/**
 * Mejoras de «Cobros» (03-12): pago por cuotas, fila por tenant en Cobros
 * pendientes y aviso de renovación a quien paga a mano.
 */
describe('Cobros: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const addonSlugs: string[] = [];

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
    await db.platformRenewalNotice.deleteMany({});
    await db.tenantSubscriptionAddon.deleteMany({ where: { addon: { slug: { in: addonSlugs } } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });

  /** Tenant que ya paga, en pago a mano, con el periodo que se le diga. */
  async function payingTenant(
    prefix: string,
    sub: { periodEnd: Date; status?: 'active' | 'past_due'; billingMode?: string },
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndedAt: new Date(Date.now() - 400 * DAY) },
    });
    const row = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: sub.status ?? 'active',
        billingMode: sub.billingMode ?? 'manual',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(sub.periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: sub.periodEnd,
      },
      include: { plan: true },
    });
    return { tenantId: owner.tenantId, plan: row.plan, email: owner.email };
  }

  async function addon(tenantId: string, name: string, price: number, nextChargeAt: Date | null) {
    const slug = `e2e-mej-${name.toLowerCase()}-${Date.now()}`;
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
      activeTotal: number;
      suspendedTotal: number;
      aging: Record<string, { amount: number; count: number }>;
      tenants: {
        tenantId: string;
        tenantStatus: string;
        amount: number;
        pendingAmount: number;
        items: { kind: string; periods?: number }[];
        contact: { email: string | null; phone: string | null; whatsapp: string | null };
        lastReminder: { kind: string; label: string } | null;
        noMandate: boolean;
        cancelAt: string | null;
        promise: unknown;
      }[];
    };
  }

  it('pago por cuotas: salda exactamente lo marcado (cuota y meses de un extra) y no duplica', async () => {
    const periodEnd = new Date(Date.now() - 70 * DAY);
    const { tenantId, plan } = await payingTenant('mej-cuotas', {
      periodEnd,
      status: 'past_due',
    });
    const price = Number(plan.priceMonthly);
    const since = new Date(Date.now() - 50 * DAY);
    const extra = await addon(tenantId, 'Seguros', 6, since);

    const account = (
      await request(app.getHttpServer()).get(`/admin/tenants/${tenantId}/account`).set(auth())
    ).body as {
      overdue: { periods: number; installments: { amount: number }[] };
      addonCharges: { tenantAddonId: string; overduePeriods: number; date: string }[];
    };
    expect(account.overdue.periods).toBe(3);
    const charge = account.addonCharges.find((c) => c.tenantAddonId === extra.id)!;
    expect(charge.overduePeriods).toBe(2);

    // Más cuotas de las que debe: no.
    await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send({ provider: 'bank_transfer', amount: 10, planInstallments: 4 })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('installments_not_owed'));

    const body = {
      provider: 'bank_transfer',
      amount: price * 2 + 12,
      planInstallments: 2,
      addons: [{ tenantAddonId: extra.id, months: 2, expectedDue: charge.date }],
      note: 'Transferencia 0042',
    };
    const res = await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send(body)
      .expect(201);
    expect(res.body.deduplicated).toBe(false);
    expect(res.body.payments).toHaveLength(2);
    expect(res.body.expected).toBe(price * 2 + 12);
    // Queda una cuota (la más reciente) por pagar.
    expect(res.body.stillOwed).toBe(price);

    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    const twoMonths = new Date(periodEnd);
    twoMonths.setUTCMonth(twoMonths.getUTCMonth() + 2);
    expect(Math.abs(sub.currentPeriodEnd.getTime() - twoMonths.getTime())).toBeLessThan(3 * DAY);
    expect(sub.status).toBe('past_due');
    const extraAfter = await db.tenantSubscriptionAddon.findUniqueOrThrow({
      where: { id: extra.id },
    });
    const twoAfter = new Date(since);
    twoAfter.setUTCMonth(twoAfter.getUTCMonth() + 2);
    expect(Math.abs(extraAfter.nextChargeAt!.getTime() - twoAfter.getTime())).toBeLessThan(3 * DAY);
    const payments = await db.tenantSubscriptionPayment.findMany({ where: { tenantId } });
    expect(payments.find((p) => p.description === 'Transferencia 0042')?.extendedPeriod).toBe(true);
    expect(Number(payments.find((p) => p.description === 'Extra: Seguros')?.amount)).toBe(12);

    // Doble clic: lo mismo otra vez no registra nada más.
    const again = await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send(body)
      .expect(201);
    expect(again.body.deduplicated).toBe(true);
    expect(await db.tenantSubscriptionPayment.count({ where: { tenantId } })).toBe(2);

    // Un mes del extra que ya no es el que se veía: no se cobra otro.
    await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send({
        provider: 'cash',
        amount: 6,
        addons: [{ tenantAddonId: extra.id, months: 1, expectedDue: charge.date }],
      })
      .expect((r) => expect([400, 409]).toContain(r.status));

    // La última cuota con menos dinero: se salda y la diferencia queda como descuento.
    const last = await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send({ provider: 'cash', amount: price - 1, planInstallments: 1 })
      .expect(201);
    expect(last.body.stillOwed).toBe(0);
    expect(last.body.payments[0].discount).toBe(1);
    const paid = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
    expect(paid.status).toBe('active');
  });

  it('pago por cuotas: la cuota de Stripe solo con «saldar la cuota fallida»', async () => {
    const { tenantId } = await payingTenant('mej-stripe', {
      periodEnd: new Date(Date.now() + 20 * DAY),
      status: 'past_due',
      billingMode: 'stripe',
    });
    await db.tenantSubscription.update({
      where: { tenantId },
      data: {
        stripeSubscriptionId: `sub_mej_${Date.now()}`,
        currentPeriodStart: new Date(Date.now() - 10 * DAY),
      },
    });
    await request(app.getHttpServer())
      .post(`/admin/tenants/${tenantId}/saas-payments/installments`)
      .set(auth())
      .send({ provider: 'bank_transfer', amount: 30, planInstallments: 1 })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('stripe_settle_required'));
  });

  it('Cobros pendientes: una fila por tenant con contacto, marcas, recordatorio y antigüedad', async () => {
    const a = await payingTenant('mej-fila', {
      periodEnd: new Date(Date.now() - 70 * DAY),
      status: 'past_due',
    });
    await db.user.updateMany({
      where: { tenantId: a.tenantId, role: 'owner' },
      data: { phone: '600 111 222' },
    });
    await addon(a.tenantId, 'Accesos', 10, new Date(Date.now() - 5 * DAY));
    await db.platformDunningEvent.create({
      data: {
        tenantId: a.tenantId,
        step: 'manual_reminder',
        periodEnd: new Date(),
        sentAt: new Date(),
      },
    });
    // Suspendido: aparte del total y de los tramos.
    const s = await payingTenant('mej-susp', {
      periodEnd: new Date(Date.now() - 40 * DAY),
      status: 'past_due',
    });
    await db.tenant.update({
      where: { id: s.tenantId },
      data: { status: 'suspended', churnReason: 'nonpayment' },
    });
    // SEPA sin el mandato firmado.
    const sepa = await payingTenant('mej-sepa', {
      periodEnd: new Date(Date.now() - 4 * DAY),
      billingMode: 'sepa',
    });

    // Promesa de pago (la crea «Recordatorios de impago»): la fila la enseña.
    const until = new Date(Date.now() + 10 * DAY).toLocaleDateString('en-CA', {
      timeZone: 'Europe/Madrid',
    });
    await request(app.getHttpServer())
      .put(`/admin/tenants/${a.tenantId}/payment-promise`)
      .set(auth())
      .send({ until, reason: 'Paga el día 10' })
      .expect(200);

    const rec = await receivables();
    const row = rec.tenants.find((t) => t.tenantId === a.tenantId)!;
    expect((row.promise as { until: string; reason: string } | null)?.until).toBe(until);
    expect(row.items.map((i) => i.kind).sort()).toEqual(['addon', 'subscription']);
    expect(row.contact.email).toBe(a.email);
    expect(row.contact.whatsapp).toBe('34600111222');
    expect(row.lastReminder?.kind).toBe('manual');
    expect(row.amount).toBe(Number(a.plan.priceMonthly) * 3 + 10);

    const susp = rec.tenants.find((t) => t.tenantId === s.tenantId)!;
    expect(susp.tenantStatus).toBe('suspended');
    expect(rec.suspendedTotal).toBeGreaterThanOrEqual(susp.pendingAmount);
    expect(rec.activeTotal + rec.suspendedTotal).toBeCloseTo(rec.total, 2);

    expect(rec.tenants.find((t) => t.tenantId === sepa.tenantId)?.noMandate).toBe(true);

    // Tramos: sus tres cuotas (70, ~40 y ~10 días) y el mes del extra (5 días).
    const agingSum = Object.values(rec.aging).reduce((x, b) => x + b.amount, 0);
    expect(agingSum).toBeCloseTo(rec.activeTotal, 2);
    expect(rec.aging['61_90']!.amount).toBeGreaterThanOrEqual(Number(a.plan.priceMonthly));
  });

  it('aviso de renovación: solo a quien paga a mano, N días antes, una vez por periodo', async () => {
    const settings = await request(app.getHttpServer())
      .get('/admin/renewal-notices/settings')
      .set(auth())
      .expect(200);
    expect(settings.body.enabled).toBe(false);
    expect(settings.body.daysBefore).toBe(7);

    const yes = await payingTenant('mej-renov', { periodEnd: new Date(Date.now() + 5 * DAY) });
    const far = await payingTenant('mej-lejos', { periodEnd: new Date(Date.now() + 12 * DAY) });
    const sepa = await payingTenant('mej-rsepa', {
      periodEnd: new Date(Date.now() + 5 * DAY),
      billingMode: 'sepa',
    });
    const exempt = await payingTenant('mej-exenta', {
      periodEnd: new Date(Date.now() + 5 * DAY),
    });
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { billingExempt: true } });
    const leaving = await payingTenant('mej-baja', {
      periodEnd: new Date(Date.now() + 5 * DAY),
    });
    await db.tenantSubscription.update({
      where: { tenantId: leaving.tenantId },
      data: { cancelRequestedAt: new Date() },
    });

    // Apagado: la tarea diaria no hace nada.
    const service = app.get(PlatformRenewalNoticeService);
    expect((await service.run()).sent).toBe(0);

    await request(app.getHttpServer())
      .put('/admin/renewal-notices/settings')
      .set(auth())
      .send({ daysBefore: 0 })
      .expect(400);
    await request(app.getHttpServer())
      .put('/admin/renewal-notices/settings')
      .set(auth())
      .send({ enabled: true, daysBefore: 7 })
      .expect(200);

    await service.run();
    const notices = await db.platformRenewalNotice.findMany({
      where: {
        tenantId: {
          in: [yes.tenantId, far.tenantId, sepa.tenantId, exempt.tenantId, leaving.tenantId],
        },
      },
    });
    expect(notices.map((n) => n.tenantId)).toEqual([yes.tenantId]);
    expect(notices[0]!.delivered).toBeGreaterThan(0);
    expect(Number(notices[0]!.amount)).toBe(Number(yes.plan.priceMonthly));
    const log = await db.platformEmailLog.findFirst({
      where: { kind: 'renewal_notice', recipient: yes.email.toLowerCase() },
    });
    expect(log).not.toBeNull();

    // Una vez por periodo (también con «Enviar ahora»).
    const again = await request(app.getHttpServer())
      .post('/admin/renewal-notices/run')
      .set(auth())
      .expect(200);
    expect(again.body.alreadyNotified).toBeGreaterThanOrEqual(1);
    expect(await db.platformRenewalNotice.count({ where: { tenantId: yes.tenantId } })).toBe(1);

    const list = await request(app.getHttpServer())
      .get('/admin/renewal-notices')
      .set(auth())
      .expect(200);
    expect(list.body.some((n: { tenantId: string }) => n.tenantId === yes.tenantId)).toBe(true);

    await request(app.getHttpServer())
      .put('/admin/renewal-notices/settings')
      .set(auth())
      .send({ enabled: false })
      .expect(200);
  });
});
