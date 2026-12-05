import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { SEPA_ADDON_SLUG, SEPA_MANDATES_ADDON_SLUG } from '@storageos/shared';
import request from 'supertest';

import { currentMrrByTenant } from '../src/common/saas-metrics';
import { CatalogPriceChangesService } from '../src/modules/billing-saas/catalog-price-changes.service';
import { PlatformSepaRemittanceService } from '../src/modules/billing-saas/platform-sepa/platform-sepa-remittance.service';
import { SepaMandateTiersService } from '../src/modules/billing-saas/sepa-mandate-tiers.service';
import { subscriptionDueOf } from '../src/modules/billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-sepa-tramos@storageos.local';
const DAY = 86_400_000;

/**
 * Domiciliación SEPA por tramos de clientes domiciliados (2026-12-05): se
 * cuentan los mandatos activos y cobrables, el suplemento va en la cuota por
 * todas las vías con el mismo importe, se avisa al 90 % una vez, las cuentas
 * que ya existían no lo pagan hasta el cambio programado, las exentas nunca y
 * con Stripe va como una línea propia (simulado).
 */
describe('Domiciliación SEPA por tramos (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let tiers: SepaMandateTiersService;
  const http = () => request(app.getHttpServer());
  const adminAuth = () => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin tramos SEPA',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    tiers = app.get(SepaMandateTiersService, { strict: false });
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
    // Los tramos de serie (por si otra suite los tocó).
    await db.subscriptionAddon.update({
      where: { slug: SEPA_MANDATES_ADDON_SLUG },
      data: {
        amountBands: {
          addonPlans: [
            { upTo: 150, amount: 0 },
            { upTo: 200, amount: 6 },
          ],
          includedPlans: [
            { upTo: 500, amount: 0 },
            { upTo: 1000, amount: 15 },
            { upTo: 1500, amount: 25 },
          ],
        },
      },
    });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
    await db.platformPriceChange.deleteMany({ where: { kind: 'sepa_tiers' } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Tenant que paga su plan (por defecto a mano), con el periodo pagado. */
  async function payingTenant(
    prefix: string,
    plan: string,
    sub: Record<string, unknown> = {},
  ): Promise<VerifiedUser> {
    const owner = await registerVerifiedUser(app, prefix);
    await setTenantPlan(owner.slug, plan);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null, trialEndedAt: new Date(Date.now() - 60 * DAY) },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: 'manual',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(Date.now() - 10 * DAY),
        currentPeriodEnd: new Date(Date.now() + 20 * DAY),
        ...sub,
      },
    });
    return owner;
  }

  /** Le da el extra SEPA (sin pasar por el autoservicio). */
  async function giveSepaAddon(tenantId: string): Promise<void> {
    const addon = await db.subscriptionAddon.findUniqueOrThrow({
      where: { slug: SEPA_ADDON_SLUG },
    });
    await db.tenantSubscriptionAddon.create({
      data: { tenantId, addonId: addon.id, priceMonthly: 9, quantity: 1, nextChargeAt: null },
    });
  }

  /**
   * `n` mandatos activos y cobrables, más otros que no cuentan: cancelado,
   * pendiente de firma, de un inquilino borrado y de uno de prueba.
   */
  async function mandates(tenantId: string, n: number, withNoise = false): Promise<void> {
    const prefix = `e2e-${tenantId.slice(0, 8)}-${Date.now()}`;
    const rows = Array.from({ length: n + (withNoise ? 4 : 0) }, (_, i) => ({
      tenantId,
      firstName: `Cliente ${i}`,
      email: `${prefix}-${i}@example.com`,
      ...(withNoise && i === n + 2 ? { deletedAt: new Date() } : {}),
      ...(withNoise && i === n + 3 ? { isTest: true } : {}),
    }));
    await db.customer.createMany({ data: rows });
    const customers = await db.customer.findMany({
      where: { tenantId, email: { startsWith: prefix } },
      select: { id: true, email: true },
      orderBy: { email: 'asc' },
    });
    const index = (email: string) => Number(email.split('-').pop()!.split('@')[0]);
    await db.sepaMandate.createMany({
      data: customers.map((c) => {
        const i = index(c.email!);
        return {
          tenantId,
          customerId: c.id,
          reference: `MND-${prefix}-${i}`,
          ibanEncrypted: 'x',
          ibanLast4: '1332',
          signedAt: new Date(),
          status: withNoise && i === n ? 'cancelled' : 'active',
          signatureStatus: withNoise && i === n + 1 ? 'pending' : i % 2 ? 'signed' : 'external',
        };
      }),
    });
  }

  async function tierRow(tenantId: string) {
    return db.tenantSubscriptionAddon.findFirst({
      where: { tenantId, addon: { slug: SEPA_MANDATES_ADDON_SLUG } },
    });
  }

  it('cuenta los mandatos cobrables y el suplemento sale igual en todas las vías', async () => {
    // Con domiciliación de la cuota: el extra SEPA va en el mismo cargo.
    const owner = await payingTenant('septier', 'starter', { billingMode: 'sepa' });
    await giveSepaAddon(owner.tenantId);
    await mandates(owner.tenantId, 170, true);

    expect(await tiers.countMandates(owner.tenantId)).toBe(170);
    await tiers.sync(owner.tenantId, { notify: false });
    const row = await tierRow(owner.tenantId);
    expect(Number(row?.priceMonthly)).toBe(6);
    expect(row?.billingMode).toBe('manual');

    // Cuota: plan + extra SEPA + suplemento (+ IVA si los precios van «+IVA»).
    const due = await subscriptionDueOf(app.get(PrismaAdminService), owner.tenantId);
    const labels = due!.nextCharge!.lines.map((l) => l.label);
    expect(labels.some((l) => l.startsWith('Domiciliaciones adicionales'))).toBe(true);
    const nextTotal = due!.nextCharge!.total;

    // Remesa SEPA (la misma cuota, contando antes).
    const remittance = app.get(PlatformSepaRemittanceService) as unknown as {
      debitFor: (t: string, d: Date, w: boolean) => Promise<{ amount: number }>;
    };
    const debit = await remittance.debitFor(owner.tenantId, new Date(), true);
    expect(debit.amount).toBe(nextTotal);

    // Simulador (la misma cuenta, el mismo plan y el extra SEPA).
    const sepa = await db.subscriptionAddon.findUniqueOrThrow({ where: { slug: SEPA_ADDON_SLUG } });
    const plan = await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } });
    const quote = await http()
      .post('/admin/quote')
      .set(adminAuth())
      .send({
        planId: plan.id,
        cycle: 'monthly',
        addons: [{ addonId: sepa.id, quantity: 1 }],
        tenantId: owner.tenantId,
      });
    expect(quote.status).toBe(200);
    expect(quote.body.sepaMandates).toMatchObject({ count: 170, amount: 6 });
    expect(quote.body.total).toBe(nextTotal);
    // Con otro número, otro tramo.
    const quote2 = await http()
      .post('/admin/quote')
      .set(adminAuth())
      .send({ planId: plan.id, addons: [{ addonId: sepa.id, quantity: 1 }], sepaMandates: 100 });
    expect(quote2.body.sepaMandates).toMatchObject({ count: 100, amount: 0 });

    // Deuda: la cuota vencida es la misma.
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { currentPeriodEnd: new Date(Date.now() - 2 * DAY) },
    });
    const owed = await subscriptionDueOf(app.get(PrismaAdminService), owner.tenantId);
    expect(owed!.overdue!.installments[0]!.amount).toBe(nextTotal);

    // MRR: el suplemento cuenta (sin IVA) entre los extras.
    const mrr = (await currentMrrByTenant(app.get(PrismaAdminService))).get(owner.tenantId);
    expect(mrr!.addons).toBeGreaterThanOrEqual(15 / 1.21 - 0.01);

    // Suscripción del tenant y Remesas: la línea con el tramo.
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const status = await http().get('/settings/billing-status/sepa-tier').set(auth);
    expect(status.status).toBe(200);
    expect(status.body.status).toMatchObject({ group: 'addon', count: 170, applies: true });
    expect(status.body.status.summary).toContain('170 clientes domiciliados');
    const summary = await http()
      .get(`/admin/tenants/${owner.tenantId}/billing-summary`)
      .set(adminAuth());
    expect(summary.body.sepaMandates.supplementMonthly).toBe(6);

    // Por debajo de 151 el suplemento desaparece.
    await db.sepaMandate.updateMany({
      where: { tenantId: owner.tenantId, status: 'active' },
      data: { status: 'cancelled' },
    });
    await tiers.sync(owner.tenantId, { notify: false });
    expect(await tierRow(owner.tenantId)).toBeNull();
  });

  it('avisa al 90 % del tramo una sola vez (correo y panel)', async () => {
    const owner = await payingTenant('septiernote', 'starter');
    await giveSepaAddon(owner.tenantId);
    await mandates(owner.tenantId, 140);
    await tiers.sync(owner.tenantId);
    await tiers.sync(owner.tenantId);
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(sub.sepaTierNotices).toEqual(['addon:150']);
    const notes = await db.notification.count({
      where: { tenantId: owner.tenantId, type: 'billing.sepa_tier' },
    });
    expect(notes).toBe(1);
    const mails = await db.platformEmailLog.count({
      where: { recipient: owner.email.toLowerCase(), kind: 'sepa_tier' },
    });
    expect(mails).toBe(1);
  });

  it('las cuentas que ya existían no pagan el tramo hasta el cambio programado; las exentas, nunca', async () => {
    const old = await payingTenant('septierold', 'pro', { sepaTiersSince: null });
    await mandates(old.tenantId, 520);
    const exempt = await payingTenant('septierexempt', 'pro');
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { billingExempt: true } });
    await mandates(exempt.tenantId, 520);

    await tiers.sync(old.tenantId);
    await tiers.sync(exempt.tenantId);
    expect(await tierRow(old.tenantId)).toBeNull();
    expect(await tierRow(exempt.tenantId)).toBeNull();
    const oldStatus = await tiers.status(old.tenantId);
    expect(oldStatus).toMatchObject({ applies: false, supplementMonthly: 0, count: 520 });

    // Vista previa y programar el cambio con aviso.
    const addon = await db.subscriptionAddon.findUniqueOrThrow({
      where: { slug: SEPA_MANDATES_ADDON_SLUG },
    });
    await db.platformPriceChange.deleteMany({ where: { kind: 'sepa_tiers' } });
    const preview = await http()
      .post('/admin/catalog/price-changes/preview')
      .set(adminAuth())
      .send({ kind: 'sepa_tiers', itemId: addon.id });
    expect(preview.status).toBe(200);
    const target = preview.body.targets.find(
      (t: { tenantId: string }) => t.tenantId === old.tenantId,
    );
    expect(target).toMatchObject({ currentMonthly: 0, newMonthly: 15, quantity: 520 });
    expect(
      preview.body.targets.some((t: { tenantId: string }) => t.tenantId === exempt.tenantId),
    ).toBe(false);
    expect(preview.body.mrrAfter).toBeGreaterThan(preview.body.mrrBefore);

    const date = new Date(Date.now() + 35 * DAY).toISOString().slice(0, 10);
    const scheduled = await http()
      .post('/admin/catalog/price-changes')
      .set(adminAuth())
      .send({ kind: 'sepa_tiers', itemId: addon.id, effectiveDate: date });
    expect(scheduled.status).toBe(201);
    expect(scheduled.body.kind).toBe('sepa_tiers');
    // Hasta la fecha, nada.
    await tiers.sync(old.tenantId);
    expect(await tierRow(old.tenantId)).toBeNull();
    expect((await tiers.status(old.tenantId))?.appliesFrom?.slice(0, 10)).toBe(date);

    // Llega la fecha: se aplica.
    await db.platformPriceChange.update({
      where: { id: scheduled.body.id },
      data: { effectiveDate: new Date(Date.now() - DAY) },
    });
    const res = await app.get(CatalogPriceChangesService).applyDue();
    expect(res.applied).toBeGreaterThanOrEqual(1);
    expect(Number((await tierRow(old.tenantId))?.priceMonthly)).toBe(15);
    expect(await tierRow(exempt.tenantId)).toBeNull();
  });

  it('con Stripe, el suplemento es una línea propia de su suscripción (simulado)', async () => {
    const owner = await payingTenant('septierstripe', 'pro', {
      billingMode: 'stripe',
      stripeSubscriptionId: 'sub_e2e_tramos',
    });
    await mandates(owner.tenantId, 1100);
    const gw = app.get(StripeGateway);
    jest.spyOn(gw, 'isConfigured').mockReturnValue(true);
    const stripe = gw.getClient();
    jest.spyOn(stripe.products, 'create').mockResolvedValue({ id: 'prod_e2e_tramos' } as never);
    jest.spyOn(stripe.subscriptionItems, 'list').mockResolvedValue({ data: [] } as never);
    const create = jest
      .spyOn(stripe.subscriptionItems, 'create')
      .mockResolvedValue({ id: 'si_e2e_tramos' } as never);
    await tiers.sync(owner.tenantId, { notify: false });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        subscription: 'sub_e2e_tramos',
        price_data: expect.objectContaining({ unit_amount: 2500 }),
        proration_behavior: 'none',
      }),
    );
    const row = await tierRow(owner.tenantId);
    expect(row).toMatchObject({ billingMode: 'stripe', stripeSubscriptionItemId: 'si_e2e_tramos' });
    expect(Number(row?.priceMonthly)).toBe(25);

    // Más de 1.500: precio a medida (aviso al super admin, una vez).
    await mandates(owner.tenantId, 450);
    const update = jest
      .spyOn(stripe.subscriptionItems, 'update')
      .mockResolvedValue({ id: 'si_e2e_tramos' } as never);
    await tiers.sync(owner.tenantId);
    await tiers.sync(owner.tenantId);
    expect(update).not.toHaveBeenCalled(); // sigue el último tramo (25 €)
    const flags = await db.tenantFollowup.count({
      where: { tenantId: owner.tenantId, title: { contains: 'domiciliación SEPA' } },
    });
    expect(flags).toBe(1);
  });
});
