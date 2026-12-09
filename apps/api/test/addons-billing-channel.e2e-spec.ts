import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';
import { SaasAddonsService } from '../src/modules/billing-saas/saas-addons.service';
import { subscriptionDueOf } from '../src/modules/billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import {
  decodeMerchantParameters,
  encodeMerchantParameters,
  signRequest,
} from '../src/modules/payments/redsys/redsys-signature';
import { StripeGateway } from '../src/modules/payments/stripe.gateway';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-addon-channel@storageos.local';
const TEST_KEY = 'sq7HjrUOBfKmC576ILgskD5srU870gJ7';
const DAY = 86_400_000;
const SLUGS = { web: 'e2e-abc-web', auto: 'e2e-abc-auto' };

/** DNI válido al azar (el NIF no se repite entre empresas). */
function randomDni(): string {
  const n = 10_000_000 + Math.floor(Math.random() * 89_999_999);
  return `${n}${'TRWAGMYFPDXBNJZSQVHLCKE'[n % 23]}`;
}

/**
 * Mejora 6 del catálogo: el extra se cobra por la misma vía que la cuota.
 * Stripe simulado (nada sale a la red), Redsys con la clave pública de pruebas
 * y el aviso firmado a mano.
 */
describe('Extras: cobro por la misma vía que la cuota (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const ids = { web: '', auto: '' };
  const http = () => request(app.getHttpServer());
  const adminAuth = () => ({ Authorization: `Bearer ${token}` });
  let prevDunning: Record<string, unknown> | null = null;

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin extras vía',
        role: 'superadmin',
      },
    });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: Object.values(SLUGS) } } });
    ids.web = (
      await db.subscriptionAddon.create({
        data: { slug: SLUGS.web, name: 'Web e2e', feature: 'web_premium', priceMonthly: 18 },
      })
    ).id;
    ids.auto = (
      await db.subscriptionAddon.create({
        data: { slug: SLUGS.auto, name: 'Auto e2e', priceMonthly: 8 },
      })
    ).id;
    const d = await db.platformDunningSettings.findFirst();
    prevDunning = d ? { ...d } : null;
    await db.platformRedsysSettings.deleteMany({});
    app = await createTestApp();
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
    const tpv = await http().put('/admin/platform-redsys/settings').set(adminAuth()).send({
      merchantCode: '999008881',
      terminal: '1',
      secretKey: TEST_KEY,
      environment: 'test',
      enabled: true,
      bizumEnabled: true,
    });
    expect(tpv.status).toBe(200);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
    await db.platformRedsysSettings.deleteMany({});
    const cur = await db.platformDunningSettings.findFirst();
    if (cur) {
      await db.platformDunningSettings.update({
        where: { id: cur.id },
        data: {
          enabled: (prevDunning?.enabled as boolean | undefined) ?? false,
          enabledAt: (prevDunning?.enabledAt as Date | null | undefined) ?? null,
        },
      });
    }
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: Object.values(SLUGS) } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Tenant que paga su plan (a mano salvo que se diga), con el periodo pagado. */
  async function payingTenant(
    prefix: string,
    sub: Record<string, unknown> = {},
  ): Promise<VerifiedUser> {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        status: 'active',
        trialEndsAt: null,
        trialEndedAt: new Date(Date.now() - 60 * DAY),
        billingLegalName: `Empresa ${prefix} SL`,
        taxId: randomDni(),
        billingAddress: 'Calle Mayor 1',
        billingCity: 'Valencia',
        billingPostalCode: '46001',
      },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: 'manual',
        currentPeriodStart: new Date(Date.now() - 10 * DAY),
        currentPeriodEnd: new Date(Date.now() + 20 * DAY),
        ...sub,
      },
    });
    return owner;
  }

  it('a mano: correo con el importe y cómo pagar, pago con tarjeta en el TPV y baja al final del mes', async () => {
    const owner = await payingTenant('abcmanual');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.web });
    expect(contracted.status).toBe(200);
    expect(contracted.body.addonCharging).toBe('separately');
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.web,
    );
    expect(row.billingMode).toBe('manual');
    expect(row.pendingAmount).toBeGreaterThan(0);

    // Correo con el importe, el TPV y la transferencia.
    const mail = await waitForEmail(owner.email, { subjectIncludes: 'Pago de Web e2e' });
    expect(mail.Text).toContain('Web e2e');
    expect(mail.Text).toContain('con tarjeta o con Bizum');

    // Cómo pagarlo, en la pantalla.
    const view = await http().get('/settings/saas-billing/addons').set(auth);
    expect(view.body.addonPayment).toMatchObject({ cardEnabled: true, bizumEnabled: true });

    // Pago con tarjeta en el TPV de la plataforma.
    const redirect = await http()
      .post(`/settings/saas-billing/addons/${row.id}/redsys`)
      .set(auth)
      .send({ payMethod: 'card' });
    expect(redirect.status).toBe(200);
    const params = decodeMerchantParameters(redirect.body.merchantParameters);
    expect(Number(params.DS_MERCHANT_AMOUNT)).toBe(Math.round(row.pendingAmount * 100));
    expect(params.DS_MERCHANT_URLOK).toMatch(/addonpay=ok$/);
    const order = params.DS_MERCHANT_ORDER as string;
    // Doble clic: la misma orden.
    const again = await http()
      .post(`/settings/saas-billing/addons/${row.id}/redsys`)
      .set(auth)
      .send({ payMethod: 'card' });
    expect(decodeMerchantParameters(again.body.merchantParameters).DS_MERCHANT_ORDER).toBe(order);
    // La de la cuota no reutiliza ni anula la del extra.
    const planRedirect = await http()
      .post('/settings/saas-billing/redsys/redirect')
      .set(auth)
      .send({ payMethod: 'card' });
    expect(
      decodeMerchantParameters(planRedirect.body.merchantParameters).DS_MERCHANT_ORDER,
    ).not.toBe(order);

    const before = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    const mp = encodeMerchantParameters({ Ds_Order: order, Ds_Response: '0000' });
    const signed = { Ds_MerchantParameters: mp, Ds_Signature: signRequest(mp, order, TEST_KEY) };
    await http().post('/webhooks/redsys/platform').send(signed).expect(200);
    await http().post('/webhooks/redsys/platform').send(signed).expect(200);
    const paid = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(paid.nextChargeAt!.getTime()).toBeGreaterThan(before.nextChargeAt!.getTime());
    const payments = await db.tenantSubscriptionPayment.findMany({
      where: { tenantId: owner.tenantId, provider: 'redsys' },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0]!.description).toBe('Extra: Web e2e');
    expect(payments[0]!.extendedPeriod).toBe(false);
    // Ya no debe nada.
    const nothing = await http()
      .post(`/settings/saas-billing/addons/${row.id}/redsys`)
      .set(auth)
      .send({});
    expect(nothing.status).toBe(400);
    expect(nothing.body.code).toBe('nothing_to_pay');

    // Baja al final del mes pagado: sigue activo con su fecha.
    const cancel = await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth);
    expect(cancel.status).toBe(200);
    const scheduled = cancel.body.summary.addons.find((a: { id: string }) => a.id === row.id);
    expect(scheduled.cancelAt).toBe(paid.nextChargeAt!.toISOString());
    expect(scheduled.suspended).toBe(false);
    const web = await http().get('/settings/tenant/web').set(auth);
    expect(web.status).not.toBe(403);
    // Otra vez: ya tiene la baja.
    const twice = await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth);
    expect(twice.body.code).toBe('addon_cancel_scheduled');
    // Volver a contratarlo: «Mantener».
    const recontract = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.web });
    expect(recontract.body.code).toBe('addon_cancel_scheduled');
    const kept = await http().post(`/settings/saas-billing/addons/${row.id}/keep`).set(auth);
    expect(kept.status).toBe(200);
    expect(
      kept.body.summary.addons.find((a: { id: string }) => a.id === row.id).cancelAt,
    ).toBeNull();

    // Se da de baja otra vez y llega el día: se quita (no debía nada).
    await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth).expect(200);
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { cancelAt: new Date(Date.now() - 1000), nextChargeAt: new Date(Date.now() - 1000) },
    });
    const svc = app.get(SaasAddonsService, { strict: false });
    expect(await svc.applyScheduledCancellations()).toBeGreaterThanOrEqual(1);
    expect(await db.tenantSubscriptionAddon.findUnique({ where: { id: row.id } })).toBeNull();
    const gone = await http().get('/settings/tenant/web').set(auth);
    expect(gone.status).toBe(403);
  });

  it('a mano con un mes empezado sin pagar: sigue hasta acabarlo y después queda la deuda', async () => {
    const owner = await payingTenant('abcowed');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    // Contratado hace 10 días y sin pagar.
    const since = new Date(Date.now() - 10 * DAY);
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { createdAt: since, nextChargeAt: since },
    });
    const cancel = await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth);
    expect(cancel.status).toBe(200);
    const scheduled = await db.tenantSubscriptionAddon.findUniqueOrThrow({
      where: { id: row.id },
    });
    // El final del mes empezado (que se paga).
    expect(scheduled.cancelAt!.getTime()).toBeGreaterThan(Date.now() + 15 * DAY);
    expect(scheduled.suspendedAt).toBeNull();

    // Llega el día sin pagar: «cancelado con deuda» de un mes.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: {
        nextChargeAt: new Date(Date.now() - 35 * DAY),
        cancelAt: new Date(Date.now() - 5 * DAY),
      },
    });
    const svc = app.get(SaasAddonsService, { strict: false });
    await svc.applyScheduledCancellations();
    const after = await http().get('/settings/saas-billing/addons').set(auth);
    const left = after.body.summary.addons.find((a: { id: string }) => a.id === row.id);
    expect(left).toMatchObject({ cancelled: true, pendingPeriods: 1 });
    expect(left.pendingAmount).toBeGreaterThan(0);
  });

  it('con la cuota en Stripe: el extra es una línea de su suscripción y la baja quita la línea sin abono', async () => {
    const owner = await payingTenant('abcstripe', {
      billingMode: 'stripe',
      stripeSubscriptionId: 'sub_e2e_abc',
      billingCycle: 'monthly',
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const gw = app.get(StripeGateway);
    jest.spyOn(gw, 'isConfigured').mockReturnValue(true);
    const stripe = gw.getClient();
    jest.spyOn(stripe.products, 'create').mockResolvedValue({ id: 'prod_e2e' } as never);
    jest.spyOn(stripe.prices, 'create').mockResolvedValue({ id: 'price_e2e' } as never);
    const create = jest
      .spyOn(stripe.subscriptionItems, 'create')
      .mockResolvedValue({ id: 'si_e2e_abc' } as never);
    const del = jest.spyOn(stripe.subscriptionItems, 'del').mockResolvedValue({} as never);

    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    expect(contracted.status).toBe(200);
    expect(contracted.body.addonCharging).toBe('stripe');
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    expect(row).toMatchObject({ billingMode: 'stripe', nextChargeAt: null, pendingAmount: 0 });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        subscription: 'sub_e2e_abc',
        price: 'price_e2e',
        proration_behavior: 'create_prorations',
      }),
    );

    // Pasada la primera jornada, la baja es al final del periodo de Stripe.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - 3 * DAY) },
    });
    const cancel = await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth);
    expect(cancel.status).toBe(200);
    expect(del).toHaveBeenCalledWith('si_e2e_abc', { proration_behavior: 'none' });
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    const scheduled = cancel.body.summary.addons.find((a: { id: string }) => a.id === row.id);
    expect(scheduled.cancelAt).toBe(sub.currentPeriodEnd.toISOString());
    expect(scheduled.pendingAmount).toBe(0);

    // «Mantener»: vuelve a ser una línea de Stripe, sin prorrateo.
    create.mockClear();
    await http().post(`/settings/saas-billing/addons/${row.id}/keep`).set(auth).expect(200);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ proration_behavior: 'none' }));
    const kept = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(kept).toMatchObject({ billingMode: 'stripe', cancelAt: null });
  });

  it('precio pactado (propuesta) en Stripe: importe propio sobre el producto', async () => {
    const owner = await payingTenant('abcpact', {
      billingMode: 'stripe',
      stripeSubscriptionId: 'sub_e2e_pact',
      billingCycle: 'monthly',
    });
    const gw = app.get(StripeGateway);
    jest.spyOn(gw, 'isConfigured').mockReturnValue(true);
    const stripe = gw.getClient();
    jest.spyOn(stripe.products, 'create').mockResolvedValue({ id: 'prod_e2e2' } as never);
    const create = jest
      .spyOn(stripe.subscriptionItems, 'create')
      .mockResolvedValue({ id: 'si_e2e_pact' } as never);
    const res = await http()
      .post(`/admin/tenants/${owner.tenantId}/addons`)
      .set(adminAuth())
      .send({ addonId: ids.web, quantity: 1, priceMonthly: 12 });
    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        price_data: expect.objectContaining({ unit_amount: 1200, currency: 'eur' }),
      }),
    );
    const row = res.body.addons.find((a: { addonId: string }) => a.addonId === ids.web);
    expect(row.billingMode).toBe('stripe');

    // Si Stripe no la acepta, se queda a mano (y se avisa al super admin).
    create.mockRejectedValueOnce(new Error('boom'));
    const other = await http()
      .post(`/admin/tenants/${owner.tenantId}/addons`)
      .set(adminAuth())
      .send({ addonId: ids.auto, quantity: 1 });
    expect(other.status).toBe(201);
    expect(
      other.body.addons.find((a: { addonId: string }) => a.addonId === ids.auto).billingMode,
    ).toBe('manual');
  });

  it('escalado: dos recordatorios por correo antes de suspender el extra', async () => {
    const owner = await payingTenant('abcdunning');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { nextChargeAt: new Date(Date.now() - 40 * DAY) },
    });
    const cur = await db.platformDunningSettings.findFirst();
    const data = {
      enabled: true,
      enabledAt: new Date(Date.now() - 100 * DAY),
      reminder1Days: 3,
      reminder2Days: 10,
      suspendDays: 21,
    };
    if (cur) await db.platformDunningSettings.update({ where: { id: cur.id }, data });
    else await db.platformDunningSettings.create({ data });

    const dunning = app.get(PlatformDunningService, { strict: false });
    const addons = app.get(SaasAddonsService, { strict: false });
    // Sin recordatorios no se suspende.
    expect(await addons.suspendLapsedManualAddons()).toBe(0);
    await dunning.runAddonReminders();
    let marks = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(marks.reminder1At).not.toBeNull();
    expect(marks.reminder2At).toBeNull();
    const mail = await waitForEmail(owner.email, { subjectIncludes: 'Pago pendiente de Auto e2e' });
    expect(mail.Text).toContain('se desactivará');
    // Uno al día como mucho.
    await dunning.runAddonReminders();
    marks = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(marks.reminder2At).toBeNull();

    // Pasados los días entre recordatorios (los mismos que la cuota), el
    // segundo; y después, la suspensión.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { reminder1At: new Date(Date.now() - 8 * DAY) },
    });
    await dunning.runAddonReminders();
    marks = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(marks.reminder2At).not.toBeNull();
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { reminder2At: new Date(Date.now() - 12 * DAY) },
    });
    expect(await addons.suspendLapsedManualAddons()).toBeGreaterThanOrEqual(1);
    const suspended = await db.tenantSubscriptionAddon.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(suspended.suspendedAt).not.toBeNull();
  });

  it('extras: no el mismo día que el recordatorio de la cuota, no a un suspendido y uno solo si van a la vez', async () => {
    const owner = await payingTenant('abcdunning2');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { nextChargeAt: new Date(Date.now() - 40 * DAY) },
    });
    const cur = await db.platformDunningSettings.findFirst();
    const data = {
      enabled: true,
      enabledAt: new Date(Date.now() - 100 * DAY),
      reminder1Days: 3,
      reminder2Days: 10,
      suspendDays: 21,
    };
    if (cur) await db.platformDunningSettings.update({ where: { id: cur.id }, data });
    else await db.platformDunningSettings.create({ data });
    const dunning = app.get(PlatformDunningService, { strict: false });
    const marked = async () =>
      (await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } })).reminder1At;

    // La cuota ya recordó esta mañana: el de los extras espera.
    await db.platformDunningEvent.create({
      data: { tenantId: owner.tenantId, step: 'reminder_1', periodEnd: new Date() },
    });
    await dunning.runAddonReminders();
    expect(await marked()).toBeNull();
    await db.platformDunningEvent.deleteMany({ where: { tenantId: owner.tenantId } });

    // Un tenant suspendido tiene ya los avisos de la suspensión.
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'suspended' } });
    await dunning.runAddonReminders();
    expect(await marked()).toBeNull();
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });

    // El cron y «Ejecutar ahora» a la vez: sale un solo correo.
    const [a, b] = await Promise.all([dunning.runAddonReminders(), dunning.runAddonReminders()]);
    expect(a + b).toBe(1);
    expect(await marked()).not.toBeNull();
  });

  it('el super admin elige: quitarlo ya o al final del mes pagado', async () => {
    const owner = await payingTenant('abcadmin');
    const res = await http()
      .post(`/admin/tenants/${owner.tenantId}/addons`)
      .set(adminAuth())
      .send({ addonId: ids.auto, quantity: 1 });
    const row = res.body.addons.find((a: { addonId: string }) => a.addonId === ids.auto);
    // Pagado por adelantado un mes.
    const until = new Date(Date.now() + 25 * DAY);
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { nextChargeAt: until, createdAt: new Date(Date.now() - 5 * DAY) },
    });
    const sched = await http()
      .delete(`/admin/tenants/${owner.tenantId}/addons/${row.id}?atPeriodEnd=true`)
      .set(adminAuth());
    expect(sched.status).toBe(200);
    expect(sched.body.addons.find((a: { id: string }) => a.id === row.id).cancelAt).toBe(
      until.toISOString(),
    );
    const undo = await http()
      .post(`/admin/tenants/${owner.tenantId}/addons/${row.id}/keep`)
      .set(adminAuth());
    expect(undo.status).toBe(201);
    const now = await http()
      .delete(`/admin/tenants/${owner.tenantId}/addons/${row.id}`)
      .set(adminAuth());
    expect(now.status).toBe(200);
    expect(now.body.addons.find((a: { id: string }) => a.id === row.id)).toBeUndefined();
  });

  it('en la cuota (SEPA): contratado tras la última cuota, la baja es al acabar el periodo y ese mes se paga aparte', async () => {
    const owner = await payingTenant('abcsepa', { billingMode: 'sepa' });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    expect(contracted.body.addonCharging).toBe('with_plan');
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    // Contratado hace 3 días; ninguna cuota ni adeudo desde entonces.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - 3 * DAY), nextChargeAt: null },
    });
    const prisma = app.get(PrismaAdminService);
    const before = await subscriptionDueOf(prisma, owner.tenantId);
    expect(before!.nextCharge!.lines.some((l) => l.label.includes('Auto e2e'))).toBe(true);

    const cancel = await http().delete(`/settings/saas-billing/addons/${row.id}`).set(auth);
    expect(cancel.status).toBe(200);
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    const scheduled = cancel.body.summary.addons.find((a: { id: string }) => a.id === row.id);
    expect(scheduled.cancelAt).toBe(sub.currentPeriodEnd.toISOString());
    expect(scheduled.pendingAmount).toBeGreaterThan(0);
    // La próxima cuota (en la fecha de la baja) ya no lo lleva.
    const after = await subscriptionDueOf(prisma, owner.tenantId);
    expect(after!.nextCharge!.lines.some((l) => l.label.includes('Auto e2e'))).toBe(false);
    expect(after!.nextCharge!.total).toBeLessThan(before!.nextCharge!.total);

    // M15: ese mes que se debe aparte sale en «Hoy» y en los recordatorios.
    await db.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { nextChargeAt: new Date(Date.now() - 5 * DAY) },
    });
    const today = await http().get('/admin/today?fresh=1').set(adminAuth());
    expect(today.status).toBe(200);
    expect(
      today.body.addonCharges.some((c: { tenantAddonId: string }) => c.tenantAddonId === row.id),
    ).toBe(true);
    const cur = await db.platformDunningSettings.findFirst();
    const data = {
      enabled: true,
      enabledAt: new Date(Date.now() - 100 * DAY),
      reminder1Days: 3,
      reminder2Days: 10,
      suspendDays: 21,
    };
    if (cur) await db.platformDunningSettings.update({ where: { id: cur.id }, data });
    else await db.platformDunningSettings.create({ data });
    await app.get(PlatformDunningService, { strict: false }).runAddonReminders();
    const marked = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(marked.reminder1At).not.toBeNull();
    // Y «Cobrar» de «Hoy» registra ese mes aparte (no va en la cuota).
    const charge = await http()
      .post(`/admin/today/addon-charges/${row.id}/charge`)
      .set(adminAuth())
      .send({ provider: 'bank_transfer' });
    expect(charge.status).toBe(201);
  });

  it('al salir de la prueba pagando por Stripe, los extras de la prueba pasan a su suscripción', async () => {
    const owner = await registerVerifiedUser(app, 'abctrial');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const contracted = await http()
      .post('/settings/saas-billing/addons')
      .set(auth)
      .send({ addonId: ids.auto });
    expect(contracted.status).toBe(200);
    const row = contracted.body.summary.addons.find(
      (a: { addonId: string }) => a.addonId === ids.auto,
    );
    expect(row).toMatchObject({ billingMode: 'manual', nextChargeAt: null });
    // Sin correo de pago: en la prueba no se cobra.
    const gw = app.get(StripeGateway);
    jest.spyOn(gw, 'isConfigured').mockReturnValue(true);
    const stripe = gw.getClient();
    jest.spyOn(stripe.products, 'create').mockResolvedValue({ id: 'prod_e2e3' } as never);
    jest.spyOn(stripe.prices, 'create').mockResolvedValue({ id: 'price_e2e3' } as never);
    const create = jest
      .spyOn(stripe.subscriptionItems, 'create')
      .mockResolvedValue({ id: 'si_e2e_trial' } as never);
    const now = Math.floor(Date.now() / 1000);
    await app.get(BillingSaasService).syncSubscriptionFromStripe({
      stripeSubscriptionId: `sub_abc_${Date.now()}`,
      stripeCustomerId: `cus_abc_${Date.now()}`,
      tenantIdHint: owner.tenantId,
      status: 'active',
      currentPeriodStart: now - 60,
      currentPeriodEnd: now + 30 * 86_400,
      cancelAtPeriodEnd: false,
      billingCycleHint: 'monthly',
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ proration_behavior: 'create_prorations' }),
    );
    const linked = await db.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } });
    expect(linked).toMatchObject({
      billingMode: 'stripe',
      stripeSubscriptionItemId: 'si_e2e_trial',
      nextChargeAt: null,
    });
  });
});
