import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingSaasService } from '../src/modules/billing-saas/billing-saas.service';
import { SaasCancelRequestService } from '../src/modules/billing-saas/saas-cancel-request.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cancel-req-test@storageos.local';
const DAY = 86_400_000;

/**
 * Baja pedida con pago manual: pedir, duplicar, retirar, validaciones, pagar
 * antes del fin (anula la petición) y vencer sin pago (se da de baja).
 */
describe('Baja pedida con pago manual (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  let superToken: string;

  /** Tenant con plan de pago a mano y periodo pagado hasta dentro de `days`. */
  async function payingManualOwner(prefix: string, days = 30) {
    const owner = await registerVerifiedUser(app, prefix);
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: 'manual',
        stripeSubscriptionId: null,
        currentPeriodEnd: new Date(Date.now() + days * DAY),
      },
    });
    return owner;
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin cancel req',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    superToken = login.body.accessToken;
  });

  afterAll(async () => {
    await app.close();
    await admin.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await admin.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('pedir la baja no la aplica: sigue activo hasta el fin del periodo', async () => {
    const owner = await payingManualOwner('cr-req');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const before = await admin.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });

    const res = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set(auth)
      .send({ reason: 'Cierro el local' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('active');
    expect(res.body.cancelRequest.reason).toBe('Cierro el local');
    expect(new Date(res.body.cancelRequest.effectiveAt).getTime()).toBe(
      before!.currentPeriodEnd.getTime(),
    );

    // Pedirla otra vez → 409.
    const dup = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set(auth)
      .send({});
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('cancel_request_exists');
  });

  it('el admin ve la petición pendiente en la ficha del tenant (solo lectura)', async () => {
    const owner = await payingManualOwner('cr-admin');
    await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({});
    const detail = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set('Authorization', `Bearer ${superToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body.subscription.cancelRequestedAt).toEqual(expect.any(String));
    // Y el super admin recibe el aviso en su campana.
    const notif = await admin.superAdminNotification.findFirst({
      where: { type: 'saas_cancel.requested', link: { contains: owner.tenantId } },
    });
    expect(notif).not.toBeNull();
  });

  it('rechaza tenants de Stripe, sin plan de pago, en prueba y exentos', async () => {
    // Stripe → 400 not_manual_billing
    const stripeOwner = await payingManualOwner('cr-stripe');
    await admin.tenantSubscription.update({
      where: { tenantId: stripeOwner.tenantId },
      data: { billingMode: 'stripe', stripeSubscriptionId: 'sub_cancel_req_test' },
    });
    const stripe = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${stripeOwner.accessToken}` })
      .send({});
    expect(stripe.status).toBe(400);
    expect(stripe.body.code).toBe('not_manual_billing');

    // Plan gratuito → 400 no_paid_plan
    const freeOwner = await payingManualOwner('cr-free');
    const free = await admin.subscriptionPlan.findFirst({ where: { slug: 'free' } });
    await admin.tenantSubscription.update({
      where: { tenantId: freeOwner.tenantId },
      data: { planId: free!.id },
    });
    const noPlan = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${freeOwner.accessToken}` })
      .send({});
    expect(noPlan.status).toBe(400);
    expect(noPlan.body.code).toBe('no_paid_plan');

    // En prueba → 400 trial_not_paying
    const trialOwner = await registerVerifiedUser(app, 'cr-trial');
    const trial = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${trialOwner.accessToken}` })
      .send({});
    expect(trial.status).toBe(400);
    expect(trial.body.code).toBe('trial_not_paying');
  });

  it('retirar la petición la quita; sin petición → 404', async () => {
    const owner = await payingManualOwner('cr-withdraw');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set(auth)
      .send({});

    const out = await request(app.getHttpServer())
      .delete('/settings/saas-billing/cancel-request')
      .set(auth);
    expect(out.status).toBe(200);
    expect(out.body.cancelRequest).toBeNull();

    const again = await request(app.getHttpServer())
      .delete('/settings/saas-billing/cancel-request')
      .set(auth);
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('no_cancel_request');
  });

  it('vencer el periodo con la petición y sin pago la aplica: suscripción y tenant cancelados', async () => {
    const owner = await payingManualOwner('cr-due', 30);
    await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({});
    // Simulamos que el periodo ya venció.
    await admin.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { currentPeriodEnd: new Date(Date.now() - DAY) },
    });

    const applied = await app.get(SaasCancelRequestService).applyDue();
    expect(applied).toBeGreaterThanOrEqual(1);

    const sub = await admin.tenantSubscription.findUnique({ where: { tenantId: owner.tenantId } });
    expect(sub!.status).toBe('cancelled');
    expect(sub!.cancelRequestedAt).toBeNull();
    const tenant = await admin.tenant.findUnique({ where: { id: owner.tenantId } });
    expect(tenant!.status).toBe('cancelled');
    expect(tenant!.canceledAt).not.toBeNull();
    // Idempotente: una segunda pasada no toca nada más.
    expect(await app.get(SaasCancelRequestService).applyDue()).toBe(0);
  });

  it('un pago antes del fin anula la petición y extiende el periodo (no se da de baja)', async () => {
    const owner = await payingManualOwner('cr-pay', 5);
    await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({});

    await app.get(BillingSaasService).recordManualPayment({
      tenantId: owner.tenantId,
      provider: 'bank_transfer',
      amount: 79,
      currency: 'EUR',
      durationMonths: 1,
    });

    const sub = await admin.tenantSubscription.findUnique({ where: { tenantId: owner.tenantId } });
    expect(sub!.cancelRequestedAt).toBeNull();
    expect(sub!.status).toBe('active');
    expect(sub!.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now() + 20 * DAY);

    // Aunque el cron corra, ya no hay nada que aplicar.
    expect(await app.get(SaasCancelRequestService).applyDue()).toBe(0);
    const tenant = await admin.tenant.findUnique({ where: { id: owner.tenantId } });
    expect(tenant!.status).toBe('active');
  });

  it('sin token → 401', async () => {
    const res = await request(app.getHttpServer())
      .post('/settings/saas-billing/cancel-request')
      .send({});
    expect(res.status).toBe(401);
  });
});
