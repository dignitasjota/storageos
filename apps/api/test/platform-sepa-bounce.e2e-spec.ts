import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridToday } from './helpers/madrid-date';
import {
  futureCollectionDate,
  PLATFORM_CREDITOR_ADDRESS,
  platformMandateBody,
} from './helpers/platform-sepa';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const ADMIN_EMAIL = 'admin-platform-sepa-bounce-test@storageos.local';

/**
 * Fase 3: devoluciones. Confirmar una remesa y luego que el banco devuelva
 * el adeudo (R-transaction) fuerza `past_due` explícitamente — y
 * `PlatformDunningService.run()` lo recoge SIN ningún cambio en
 * `platform-dunning.service.ts` (ya es agnóstico del origen del impago).
 */
describe('Platform SEPA — devoluciones/bounce (e2e)', () => {
  let app: INestApplication;
  let adminClient: PrismaClient;
  let superAdminToken: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    adminClient = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await adminClient.platformSepaSettings.deleteMany({});
    await adminClient.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await adminClient.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Platform SEPA Bounce Test',
        role: 'superadmin',
      },
    });
    app = await createTestApp();

    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    if (login.status !== 200 && login.status !== 201) {
      throw new Error(`super admin login falló: ${login.status} ${JSON.stringify(login.body)}`);
    }
    superAdminToken = login.body.accessToken;

    await request(app.getHttpServer())
      .put('/admin/platform-sepa/settings')
      .set({ Authorization: `Bearer ${superAdminToken}` })
      .send({
        creditorName: 'TrasterOS SL',
        ...PLATFORM_CREDITOR_ADDRESS,
        creditorId: 'ES23ZZZ47690558N',
        creditorIban: 'ES9121000418450200051332',
        enabled: true,
      });
  });

  afterAll(async () => {
    await adminClient.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await adminClient.platformSepaSettings.deleteMany({});
    await adminClient.$disconnect();
    await app.close();
    await cleanupTestTenants();
  });

  const adminAuth = () => ({ Authorization: `Bearer ${superAdminToken}` });

  it('confirmar → devolver → past_due explícito → el dunning ya existente lo recoge sin cambios', async () => {
    // `run()` evalúa TODOS los tenants past_due de la BD compartida de test
    // (no solo el de este spec) — con muchas suites e2e acumuladas puede
    // tardar más de los 30s por defecto de Jest.
    // --- Da de alta el tenant en modo sepa, cobra la remesa. ---
    const owner = await registerVerifiedUser(app, 'sepa-bounce');
    // Cliente que ya paga a mano: el paso a SEPA lo hace el admin (en prueba,
    // firmar el mandato ya lo pasaría a domiciliación).
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active' },
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await request(app.getHttpServer())
      .post('/settings/saas-billing/sepa-mandate')
      .set(auth)
      .send(platformMandateBody('ES9121000418450200051332'));
    await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/billing-mode`)
      .set(adminAuth())
      .send({ mode: 'sepa' })
      .expect(200);
    const periodBefore = new Date(Date.now() + 2 * 24 * 3600 * 1000);
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { currentPeriodEnd: periodBefore, status: 'active' },
    });

    const created = await request(app.getHttpServer())
      .post('/admin/platform-sepa/remittances')
      .set(adminAuth())
      .send({
        name: 'Remesa con devolución',
        collectionDate: futureCollectionDate(10),
        tenantIds: [owner.tenantId],
      });
    expect(created.status).toBe(201);

    // El banco ya ha cobrado: la fecha de cobro pasa a hoy (no se confirma antes).
    await adminClient.platformSepaRemittance.update({
      where: { id: created.body.id },
      data: { collectionDate: new Date(`${madridToday()}T00:00:00Z`) },
    });
    const confirm = await request(app.getHttpServer())
      .post(`/admin/platform-sepa/remittances/${created.body.id}/confirm`)
      .set(adminAuth());
    expect(confirm.status).toBe(200);

    const subAfterConfirm = await adminClient.tenantSubscription.findUnique({
      where: { tenantId: owner.tenantId },
    });
    expect(subAfterConfirm!.status).toBe('active');

    const item = await adminClient.platformSepaRemittanceItem.findFirstOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(item.itemStatus).toBe('collected');

    // --- El banco devuelve el adeudo (R-transaction). ---
    const bounced = await request(app.getHttpServer())
      .post(`/admin/platform-sepa/remittance-items/${item.id}/bounce`)
      .set(adminAuth())
      .send({ reason: 'Cuenta cerrada' });
    expect(bounced.status).toBe(200);

    const alreadyBounced = await request(app.getHttpServer())
      .post(`/admin/platform-sepa/remittance-items/${item.id}/bounce`)
      .set(adminAuth())
      .send({});
    expect(alreadyBounced.status).toBe(400);
    expect(alreadyBounced.body.code).toBe('item_not_collected');

    // El item queda `bounced` con el motivo y el periodo que pagaba se retira:
    // el fin vuelve a donde estaba antes de confirmar (aún no ha vencido, así
    // que la suscripción sigue activa hasta entonces).
    const itemAfter = await adminClient.platformSepaRemittanceItem.findUniqueOrThrow({
      where: { id: item.id },
    });
    expect(itemAfter.itemStatus).toBe('bounced');
    expect(itemAfter.bounceReason).toBe('Cuenta cerrada');
    expect(itemAfter.bouncedAt).not.toBeNull();

    const subAfterBounce = await adminClient.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(subAfterBounce.currentPeriodEnd.getTime()).toBe(periodBefore.getTime());
    expect(subAfterBounce.currentPeriodEnd.getTime()).toBeLessThan(
      subAfterConfirm!.currentPeriodEnd.getTime(),
    );
    expect(subAfterBounce.status).toBe('active');

    // --- La siguiente remesa vuelve a domiciliar el mismo periodo. ---
    const retry = await request(app.getHttpServer())
      .post('/admin/platform-sepa/remittances')
      .set(adminAuth())
      .send({
        name: 'Reintento',
        collectionDate: futureCollectionDate(15),
        tenantIds: [owner.tenantId],
      });
    expect(retry.status).toBe(201);
    const retryItem = await adminClient.platformSepaRemittanceItem.findFirstOrThrow({
      where: { tenantId: owner.tenantId, itemStatus: 'pending' },
    });
    expect(retryItem.periodCovered.toISOString().slice(0, 10)).toBe(
      item.periodCovered.toISOString().slice(0, 10),
    );
    expect(retryItem.endToEndId).not.toBe(item.endToEndId);
    expect(retryItem.endToEndId.endsWith('-R1')).toBe(true);

    // --- Con el periodo vencido y el adeudo aún en el banco no se suspende. ---
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        currentPeriodEnd: new Date(Date.now() - 25 * 24 * 3600 * 1000),
        status: 'past_due',
      },
    });
    await request(app.getHttpServer())
      .put('/admin/platform-dunning/settings')
      .set(adminAuth())
      .send({ enabled: true, reminder1Days: 3, reminder2Days: 10, suspendDays: 21 })
      .expect(200);
    await request(app.getHttpServer())
      .post('/admin/platform-dunning/run')
      .set(adminAuth())
      .expect(201);
    let tenantDetail = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set(adminAuth());
    expect(tenantDetail.body.status).not.toBe('suspended');

    // --- Remesa cancelada con la orden firmada: la cuota espera a que se
    // presente otra remesa, no es impago (no se reclama ni se suspende). ---
    await adminClient.platformSepaRemittance.update({
      where: { id: retry.body.id },
      data: { status: 'cancelled' },
    });
    // Como si el escalado llevara tiempo activado (si no, cuenta desde hoy).
    await adminClient.platformDunningSettings.updateMany({
      data: { enabledAt: new Date('2020-01-01') },
    });
    const waiting = await request(app.getHttpServer())
      .post('/admin/platform-dunning/run')
      .set(adminAuth());
    expect(waiting.status).toBe(201);
    tenantDetail = await request(app.getHttpServer())
      .get(`/admin/tenants/${owner.tenantId}`)
      .set(adminAuth());
    expect(tenantDetail.body.status).not.toBe('suspended');
    expect(
      await adminClient.platformDunningEvent.count({
        where: { tenantId: owner.tenantId, step: { in: ['reminder_1', 'reminder_2', 'suspend'] } },
      }),
    ).toBe(0);

    // --- Sin orden firmada sí es impago: el escalado lo recoge (un paso por
    // día, empezando por el primer recordatorio). ---
    await adminClient.platformSepaMandate.updateMany({
      where: { tenantId: owner.tenantId },
      data: { status: 'cancelled' },
    });
    const run = await request(app.getHttpServer())
      .post('/admin/platform-dunning/run')
      .set(adminAuth());
    expect(run.status).toBe(201);
    // Hoy ya se le avisó al devolverse el adeudo: un aviso al día como mucho.
    expect(run.body.reminders).toBe(0);
    // Los días cuentan desde la devolución (hoy): el primer recordatorio, a los 3.
    const early = await app
      .get(PlatformDunningService)
      .run(new Date(Date.now() + 24 * 3600 * 1000));
    expect(early.reminders).toBe(0);
    const tomorrow = await app
      .get(PlatformDunningService)
      .run(new Date(Date.now() + 3 * 24 * 3600 * 1000));
    expect(tomorrow.reminders).toBeGreaterThanOrEqual(1);
    const steps = await adminClient.platformDunningEvent.findMany({
      where: { tenantId: owner.tenantId, step: { in: ['reminder_1', 'reminder_2', 'suspend'] } },
    });
    expect(steps.map((e) => e.step)).toEqual(['reminder_1']);
    await adminClient.platformDunningSettings.updateMany({
      data: { enabled: false, enabledAt: null },
    });

    // Sin token → 401.
    const noAuth = await request(app.getHttpServer()).post(
      `/admin/platform-sepa/remittance-items/${item.id}/bounce`,
    );
    expect(noAuth.status).toBe(401);
  }, 60_000);

  it('devolver un item ya pendiente (nunca confirmado) → 400', async () => {
    const owner = await registerVerifiedUser(app, 'sepa-bounce-pending');
    // Cliente que ya paga a mano: el paso a SEPA lo hace el admin (en prueba,
    // firmar el mandato ya lo pasaría a domiciliación).
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active' },
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await request(app.getHttpServer())
      .post('/settings/saas-billing/sepa-mandate')
      .set(auth)
      .send(platformMandateBody('ES6621000418401234567891'));
    await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/billing-mode`)
      .set(adminAuth())
      .send({ mode: 'sepa' })
      .expect(200);
    await adminClient.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { currentPeriodEnd: new Date(Date.now() + 1 * 24 * 3600 * 1000), status: 'active' },
    });

    const created = await request(app.getHttpServer())
      .post('/admin/platform-sepa/remittances')
      .set(adminAuth())
      .send({
        name: 'Remesa sin confirmar',
        collectionDate: futureCollectionDate(10),
        tenantIds: [owner.tenantId],
      });
    expect(created.status).toBe(201);

    const item = await adminClient.platformSepaRemittanceItem.findFirstOrThrow({
      where: { tenantId: owner.tenantId },
    });
    expect(item.itemStatus).toBe('pending');

    const bounce = await request(app.getHttpServer())
      .post(`/admin/platform-sepa/remittance-items/${item.id}/bounce`)
      .set(adminAuth())
      .send({});
    expect(bounce.status).toBe(400);
    expect(bounce.body.code).toBe('item_not_collected');
  });
});
