import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const ADMIN_EMAIL = 'admin-smp-test@storageos.local';

describe('Admin SaaS manual payment (e2e)', () => {
  let app: INestApplication;
  let adminClient: PrismaClient;
  let token: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    adminClient = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await adminClient.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await adminClient.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin SMP Test',
        role: 'superadmin',
      },
    });
    app = await createTestApp();

    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    if (login.status !== 200 && login.status !== 201) {
      throw new Error(`super admin login fallo: ${login.status} ${JSON.stringify(login.body)}`);
    }
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await app.close();
    await adminClient.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await adminClient.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('registra un pago manual, extiende el periodo y soporta descuento', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp');

    const before = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(before.status).toBe(200);
    const periodEndBefore = new Date(before.body.subscription.currentPeriodEnd).getTime();

    // Pago manual por transferencia, 2 meses
    const created = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'bank_transfer', amount: 58, durationMonths: 2 });
    expect(created.status).toBe(201);
    expect(created.body.provider).toBe('bank_transfer');
    expect(created.body.status).toBe('paid');
    expect(created.body.amount).toBe(58);
    const newPeriodEnd = new Date(created.body.periodEnd).getTime();
    expect(newPeriodEnd).toBeGreaterThan(periodEndBefore);

    // El detalle del tenant refleja el periodo extendido + status active
    const after = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(new Date(after.body.subscription.currentPeriodEnd).getTime()).toBe(newPeriodEnd);
    expect(after.body.subscription.status).toBe('active');

    // Aparece en el historial
    const list = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}/saas-payments`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].provider).toBe('bank_transfer');
    expect(list.body[0].discount).toBeNull();

    // Segundo pago en efectivo con descuento, 1 mes → extiende desde el nuevo fin
    const withDiscount = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'cash', amount: 20, discount: 9, durationMonths: 1 });
    expect(withDiscount.status).toBe(201);
    expect(withDiscount.body.discount).toBe(9);
    expect(new Date(withDiscount.body.periodEnd).getTime()).toBeGreaterThan(newPeriodEnd);

    // Validación: importe negativo -> 400
    const bad = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'other', amount: -5, durationMonths: 1 });
    expect(bad.status).toBe(400);

    // Sin token -> 401
    const noAuth = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .send({ provider: 'cash', amount: 10, durationMonths: 1 });
    expect(noAuth.status).toBe(401);
  });

  it('es idempotente ante doble submit: dos pagos idénticos en <60s no duplican', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-idem');
    const before = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    const periodEndBefore = new Date(before.body.subscription.currentPeriodEnd).getTime();

    const p1 = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'bank_transfer', amount: 99, durationMonths: 3 });
    expect(p1.status).toBe(201);
    // Doble clic: mismo provider + importe → devuelve el mismo pago, no duplica.
    const p2 = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'bank_transfer', amount: 99, durationMonths: 3 });
    expect(p2.status).toBe(201);
    expect(p2.body.id).toBe(p1.body.id);

    // Solo un pago en el historial.
    const list = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}/saas-payments`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.body).toHaveLength(1);

    // El periodo se extendió UNA sola vez (no el doble).
    const after = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    const periodEnd = new Date(after.body.subscription.currentPeriodEnd).getTime();
    expect(periodEnd).toBe(new Date(p1.body.periodEnd).getTime());
    expect(periodEnd).toBeGreaterThan(periodEndBefore);
  });

  it('dos cobros del mismo importe con distinto concepto (dos extras) no se confunden', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-two');
    const billing = app.get(BillingSaasService, { strict: false });
    const a = await billing.recordManualPayment({
      tenantId: owner.tenantId,
      provider: 'cash',
      amount: 12,
      currency: 'EUR',
      durationMonths: 1,
      extendsPeriod: false,
      description: 'Add-on: Asistente IA',
    });
    const b = await billing.recordManualPayment({
      tenantId: owner.tenantId,
      provider: 'cash',
      amount: 12,
      currency: 'EUR',
      durationMonths: 1,
      extendsPeriod: false,
      description: 'Add-on: Seguros',
    });
    expect(b.id).not.toBe(a.id);
  });

  it('dos pagos IDÉNTICOS CONCURRENTES (doble clic real) no duplican ni extienden el periodo dos veces', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-race');
    const before = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    const periodEndBefore = new Date(before.body.subscription.currentPeriodEnd).getTime();

    // Ambas peticiones salen A LA VEZ (Promise.all): sin el lock por tenant,
    // las dos verían la ventana de dedup vacía antes de que cualquiera
    // comprometiera su escritura.
    const body = { provider: 'bank_transfer', amount: 77, durationMonths: 2 };
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
        .set('Authorization', `Bearer ${token}`)
        .send(body),
      request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
        .set('Authorization', `Bearer ${token}`)
        .send(body),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    // Una de las dos ganó el claim y creó el pago; la otra vio el dedup y
    // devolvió el MISMO registro (no un duplicado).
    expect(r2.body.id).toBe(r1.body.id);

    const list = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}/saas-payments`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.body).toHaveLength(1);

    // El periodo se extendió UNA sola vez (2 meses), no el doble (4 meses).
    const after = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${token}`);
    const periodEnd = new Date(after.body.subscription.currentPeriodEnd).getTime();
    const monthMs = 28 * 24 * 3600 * 1000;
    expect(periodEnd - periodEndBefore).toBeLessThan(3 * monthMs);
    expect(periodEnd - periodEndBefore).toBeGreaterThan(1.5 * monthMs);
  });

  it('el crédito manual se SUMA al periodo de Stripe (acumulador permanente)', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-acc');

    // El acumulador solo aplica a tenants que YA pagan por Stripe (para que el
    // webhook sume el crédito por encima); se lo vinculamos antes del pago manual.
    const stripeSubscriptionId = `sub_acc_${Date.now()}`;
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { stripeSubscriptionId },
    });

    // Pago manual de 1 mes → acumula sus días en manual_extension_days
    const manual = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'cash', amount: 29, durationMonths: 1 });
    expect(manual.status).toBe(201);

    const sub = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    const manualDays = sub?.manualExtensionDays ?? 0;
    expect(manualDays).toBeGreaterThanOrEqual(28);

    // Simula un webhook de Stripe que fija el periodo a "ahora + 90 días".
    const svc = app.get(BillingSaasService, { strict: false });
    const nowSec = Math.floor(Date.now() / 1000);
    const stripeEndSec = nowSec + 90 * 24 * 3600;
    await svc.syncSubscriptionFromStripe({
      stripeSubscriptionId,
      stripeCustomerId: `cus_acc_${Date.now()}`,
      tenantIdHint: owner.tenantId,
      status: 'active',
      currentPeriodStart: nowSec,
      currentPeriodEnd: stripeEndSec,
      cancelAtPeriodEnd: false,
    });

    // El periodo efectivo = fecha de Stripe + los días manuales (no se pisa).
    const after = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    const expectedEndMs = stripeEndSec * 1000 + manualDays * 24 * 3600 * 1000;
    expect(Math.abs((after?.currentPeriodEnd.getTime() ?? 0) - expectedEndMs)).toBeLessThan(1000);
    // El acumulador no se toca en el webhook (crédito permanente).
    expect(after?.manualExtensionDays).toBe(manualDays);
  });

  it('un cobro con extendsPeriod=false NO toca el periodo ni el acumulador', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-noext');

    const before = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    const periodEndBefore = before!.currentPeriodEnd.getTime();
    const manualDaysBefore = before!.manualExtensionDays;

    // Cobro puntual de un add-on (15 €), sin extender el periodo.
    const created = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'cash', amount: 15, durationMonths: 1, extendsPeriod: false });
    expect(created.status).toBe(201);
    expect(created.body.amount).toBe(15);

    // El pago se registra (sale en el historial)…
    const list = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}/saas-payments`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.body).toHaveLength(1);

    // …pero el periodo y el acumulador NO cambian.
    const after = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(after!.currentPeriodEnd.getTime()).toBe(periodEndBefore);
    expect(after!.manualExtensionDays).toBe(manualDaysBefore);
  });

  it('un pago de suscripción a un tenant en TRIAL lo pasa a active', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-trial');
    // Aseguramos que arranca en trial.
    await adminClient.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() + 5 * 86_400_000) },
    });

    const pay = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'bank_transfer', amount: 49, durationMonths: 1 });
    expect(pay.status).toBe(201);

    // Al pagar la suscripción, el tenant deja de ser trial → active.
    const tenant = await adminClient.tenant.findUnique({ where: { id: owner.tenantId } });
    expect(tenant!.status).toBe('active');
    // Sin la fecha de prueba: «Reactivar» no lo devuelve a prueba.
    expect(tenant!.trialEndsAt).toBeNull();
  });

  it('enforcement manual: periodo vencido → past_due + banner; el pago cuenta desde la fecha debida', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-enf');

    // Simula un tenant de pago manual (sin Stripe) cuyo periodo venció hace 10 días.
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        stripeSubscriptionId: null,
        currentPeriodStart: new Date(Date.now() - 40 * 24 * 3600 * 1000),
        currentPeriodEnd: tenDaysAgo,
      },
    });
    await adminClient.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });

    // El enforcement lo marca past_due.
    const dunning = app.get(PlatformDunningService, { strict: false });
    const flagged = await dunning.markLapsedManualPastDue();
    expect(flagged).toBeGreaterThanOrEqual(1);

    const sub1 = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(sub1!.status).toBe('past_due');

    // El tenant ve el banner (billing-status: pastDue + planManual, sin Stripe).
    const status = await request(app.getHttpServer())
      .get('/settings/billing-status')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(status.status).toBe(200);
    expect(status.body.pastDue).toBe(true);
    expect(status.body.planManual).toBe(true);
    expect(status.body.hasIssue).toBe(true);

    // Paga 1 mes: el nuevo periodo cuenta desde la fecha DEBIDA (hace 10 días),
    // no desde hoy → fin ≈ hoy+20d, y como cubre "ahora" vuelve a active.
    const pay = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'bank_transfer', amount: 79, durationMonths: 1 });
    expect(pay.status).toBe(201);

    const sub2 = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(sub2!.status).toBe('active');
    const newEndMs = sub2!.currentPeriodEnd.getTime();
    // Contado desde la fecha debida (−10d): fin ≈ hoy+20d. Si contara desde hoy
    // sería hoy+30d → nuestro fin es claramente menor que hoy+27d.
    expect(newEndMs).toBeGreaterThan(Date.now()); // cubre "ahora" (active)
    expect(newEndMs).toBeLessThan(Date.now() + 27 * 24 * 3600 * 1000);
  });

  it('pasa un tenant de Stripe a pago manual: desvincula + conserva el periodo', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-switch');

    // Simula un tenant que hoy paga por Stripe.
    const periodEnd = new Date(Date.now() + 20 * 24 * 3600 * 1000);
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        stripeSubscriptionId: `sub_switch_${Date.now()}`,
        stripeCustomerId: `cus_switch_${Date.now()}`,
        currentPeriodEnd: periodEnd,
        manualExtensionDays: 15,
        billingMode: 'stripe',
      },
    });

    // Pasar a pago manual (la cancelación en Stripe es best-effort: con clave
    // dummy falla silenciosa, pero la desvinculación se aplica igual).
    const res = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/switch-to-manual`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const sub = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(sub!.stripeSubscriptionId).toBeNull();
    // El cliente de Stripe se conserva (avisos tardíos y volver a suscribirse).
    expect(sub!.stripeCustomerId).not.toBeNull();
    expect(sub!.status).toBe('active');
    expect(sub!.manualExtensionDays).toBe(0); // reset (el crédito ya está en el periodo)
    // Conserva el periodo ya pagado.
    expect(sub!.currentPeriodEnd.getTime()).toBe(periodEnd.getTime());

    // Sin token → 401.
    const noAuth = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/switch-to-manual`)
      .send();
    expect(noAuth.status).toBe(401);
  });

  it('los extras que cobraba Stripe pasan a cobro manual al dejar Stripe (cambio de modo y fin de la suscripción)', async () => {
    const slug = `addon-orphan-${Date.now()}`;
    const addon = await adminClient.subscriptionAddon.create({
      data: { slug, name: 'Extra de prueba', priceMonthly: 9 },
    });
    try {
      for (const via of ['switch', 'stripe_ended'] as const) {
        const owner = await registerVerifiedUser(app, `admin-smp-orphan-${via.replace('_', '')}`);
        const stripeSub = `sub_orphan_${via}_${Date.now()}`;
        await adminClient.tenantSubscription.update({
          where: { tenantId: owner.tenantId },
          data: {
            status: 'active',
            stripeSubscriptionId: stripeSub,
            stripeCustomerId: `cus_orphan_${via}_${Date.now()}`,
            billingMode: 'stripe',
          },
        });
        await adminClient.tenant.update({
          where: { id: owner.tenantId },
          data: { status: 'active', trialEndsAt: null },
        });
        const assignment = await adminClient.tenantSubscriptionAddon.create({
          data: {
            tenantId: owner.tenantId,
            addonId: addon.id,
            priceMonthly: 9,
            quantity: 1,
            billingMode: 'stripe',
            stripeSubscriptionItemId: 'si_fake',
            nextChargeAt: null,
          },
        });

        if (via === 'switch') {
          await request(app.getHttpServer())
            .post(`/admin/tenants/${owner.tenantId}/switch-to-manual`)
            .set('Authorization', `Bearer ${token}`)
            .expect(200);
        } else {
          // El tenant cancela en el portal de Stripe → aviso de suscripción terminada.
          await app.get(BillingSaasService).syncSubscriptionFromStripe({
            stripeSubscriptionId: stripeSub,
            stripeCustomerId: 'cus_x',
            tenantIdHint: owner.tenantId,
            status: 'canceled',
            currentPeriodStart: Math.floor(Date.now() / 1000) - 86_400,
            currentPeriodEnd: Math.floor(Date.now() / 1000) + 86_400,
            cancelAtPeriodEnd: false,
          });
        }

        const row = await adminClient.tenantSubscriptionAddon.findUniqueOrThrow({
          where: { id: assignment.id },
        });
        expect(row.billingMode).toBe('manual');
        expect(row.stripeSubscriptionItemId).toBeNull();
        // Vuelve a la bandeja de cobros de «Hoy».
        expect(row.nextChargeAt).not.toBeNull();
      }
    } finally {
      await adminClient.tenantSubscriptionAddon.deleteMany({ where: { addonId: addon.id } });
      await adminClient.subscriptionAddon.delete({ where: { id: addon.id } });
    }
  });

  it('un extra suspendido no se reasigna: se reactiva, con su cobro', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-reassign');
    // Un extra contratado en la prueba no se cobra hasta que paga el plan: el
    // tenant ya paga.
    await adminClient.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active' },
    });
    const addon = await adminClient.subscriptionAddon.create({
      data: { slug: `addon-reassign-${Date.now()}`, name: 'Extra reasignado', priceMonthly: 5 },
    });
    try {
      const auth = { Authorization: `Bearer ${token}` };
      const assigned = await request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/addons`)
        .set(auth)
        .send({ addonId: addon.id, quantity: 1 });
      expect([200, 201]).toContain(assigned.status);
      const row = await adminClient.tenantSubscriptionAddon.findFirstOrThrow({
        where: { tenantId: owner.tenantId, addonId: addon.id },
      });
      await request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/addons/${row.id}/suspend`)
        .set(auth)
        .then((r) => expect([200, 201]).toContain(r.status));
      // La suspensión conserva su fecha de cobro: es su deuda (decisión 9).
      expect(
        (await adminClient.tenantSubscriptionAddon.findUniqueOrThrow({ where: { id: row.id } }))
          .nextChargeAt,
      ).not.toBeNull();

      // Reasignarlo ya no lo reactiva (pisaba el precio y la nota): 409.
      await request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/addons`)
        .set(auth)
        .send({ addonId: addon.id, quantity: 1 })
        .expect(409);
      // «Reactivar» lo devuelve a la bandeja con su cobro.
      await request(app.getHttpServer())
        .post(`/admin/tenants/${owner.tenantId}/addons/${row.id}/reactivate`)
        .set(auth)
        .then((r) => expect([200, 201]).toContain(r.status));
      const after = await adminClient.tenantSubscriptionAddon.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect(after.suspendedAt).toBeNull();
      expect(after.nextChargeAt).not.toBeNull();
    } finally {
      await adminClient.tenantSubscriptionAddon.deleteMany({ where: { addonId: addon.id } });
      await adminClient.subscriptionAddon.delete({ where: { id: addon.id } });
    }
  });

  it('enforcement manual: un pago parcial que no cubre "ahora" sigue past_due', async () => {
    const owner = await registerVerifiedUser(app, 'admin-smp-partial');

    // Periodo vencido hace 40 días.
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'past_due',
        stripeSubscriptionId: null,
        currentPeriodStart: new Date(Date.now() - 70 * 24 * 3600 * 1000),
        currentPeriodEnd: new Date(Date.now() - 40 * 24 * 3600 * 1000),
      },
    });

    // Paga 1 mes: −40d + 1mes ≈ −10d (aún en el pasado) → sigue past_due.
    const pay = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/saas-payments/manual`)
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: 'cash', amount: 79, durationMonths: 1 });
    expect(pay.status).toBe(201);

    const sub = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(sub!.status).toBe('past_due');
    expect(sub!.currentPeriodEnd.getTime()).toBeLessThan(Date.now());
  });
});
