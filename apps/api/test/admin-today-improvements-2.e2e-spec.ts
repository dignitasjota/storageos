import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AdminTodayToolsService, spainHour } from '../src/modules/admin/admin-today-tools.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const DAY = 86_400_000;

describe('Mejoras de «Hoy» del panel admin (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  let adminId: string;
  let adminEmail: string;
  let otherId: string;
  let repId: string;
  const api = () => request(app.getHttpServer());
  const today = async () => (await api().get('/admin/today?fresh=1').set(auth).expect(200)).body;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.adminTodaySnooze.deleteMany({});
    await db.adminTodayDaily.deleteMany({});
    app = await createTestApp();
    const admin = await seedSuperAdmin('todayplus');
    adminId = admin.id;
    adminEmail = admin.email;
    otherId = (await seedSuperAdmin('todayplusb')).id;
    repId = (await seedSuperAdmin('todayplusrep')).id;
    await db.superAdmin.update({ where: { id: repId }, data: { role: 'sales' } });
    const login = await api()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };
  });

  afterAll(async () => {
    await db.adminTodaySnooze.deleteMany({});
    await db.adminTodayDaily.deleteMany({});
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  /** Una prueba terminada sin pagar (un aviso que se puede apartar y encargar). */
  async function expired(prefix: string) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'expired', currentPeriodEnd: new Date(Date.now() - 2 * DAY) },
    });
    return owner;
  }

  it('encarga un aviso a alguien, le avisa y se quita al resolverse', async () => {
    const owner = await expired('todayplus-a');
    const item = { kind: 'trial_expired', ref: owner.tenantId, label: 'Reabrir' };
    await api()
      .post('/admin/today/assign')
      .set(auth)
      .send({ ...item, superAdminId: otherId })
      .expect(204);
    const body = await today();
    expect(body.assignments).toContainEqual(
      expect.objectContaining({ ref: owner.tenantId, superAdminId: otherId }),
    );
    expect(
      await db.superAdminNotification.count({
        where: { type: 'today.assigned', recipientId: otherId },
      }),
    ).toBe(1);
    // Ni a un comercial ni para tickets (tienen su propio botón).
    await api()
      .post('/admin/today/assign')
      .set(auth)
      .send({ ...item, superAdminId: repId })
      .expect(404);
    await api()
      .post('/admin/today/assign')
      .set(auth)
      .send({ kind: 'ticket', ref: owner.tenantId, superAdminId: otherId })
      .expect(400);

    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * DAY) },
    });
    await today();
    expect(await db.adminTodayAssignment.count({ where: { ref: owner.tenantId } })).toBe(0);
  });

  it('apartar con motivo deja el motivo y quién fue', async () => {
    const owner = await expired('todayplus-r');
    await api()
      .post('/admin/today/snoozes')
      .set(auth)
      .send({ kind: 'trial_expired', ref: owner.tenantId, days: 7, reason: 'Paga el viernes' })
      .expect(204);
    const row = (await today()).snoozes.find((s: { ref: string }) => s.ref === owner.tenantId);
    expect(row).toMatchObject({ reason: 'Paga el viernes' });
    expect(row.createdByName).toContain('todayplus');
  });

  it('fuera de plazo y por vencer, los prospectos en una línea y la tendencia', async () => {
    await db.platformLead.create({
      data: {
        contactName: 'Sin tocar',
        email: 'todayplus-e2e@e2e.local',
        source: 'other',
        salesRepId: repId,
        createdById: adminId,
      },
    });
    const body = await today();
    expect(body.salesUntouched.count).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(body.failedJobGroups)).toBe(true);

    const tools = app.get(AdminTodayToolsService);
    await tools.recordDay(new Date(Date.now() - DAY));
    await tools.recordDay();
    const trend = (await api().get('/admin/today/trend').set(auth).expect(200)).body;
    expect(trend).toHaveLength(2);
    expect(trend[1]).toMatchObject({ urgent: expect.any(Number), closed: expect.any(Number) });
    await db.platformLead.deleteMany({ where: { email: 'todayplus-e2e@e2e.local' } });
  });

  it('el resumen personal llega a su hora, una vez al día', async () => {
    await api()
      .put('/admin/today/summary-settings')
      .set(auth)
      .send({ hour: 8, email: false, push: false })
      .expect(400);
    const hour = spainHour(new Date());
    const saved = await api()
      .put('/admin/today/summary-settings')
      .set(auth)
      .send({ hour, email: true, push: true })
      .expect(200);
    expect(saved.body).toEqual({ hour, email: true, push: true });
    const tools = app.get(AdminTodayToolsService);
    expect(await tools.sendDueSummaries()).toBe(1);
    expect(await tools.sendDueSummaries()).toBe(0);
    const mail = await waitForEmail(adminEmail, { subjectIncludes: 'Hoy' });
    expect(mail.Text).toContain('/admin/today');
    expect(
      await db.superAdminNotification.count({
        where: { type: 'today.summary', recipientId: adminId },
      }),
    ).toBe(1);
    await api().post('/admin/today/summary-settings/test').set(auth).expect(204);
  });
});
