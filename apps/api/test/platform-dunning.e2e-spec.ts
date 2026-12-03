import { PrismaClient } from '@prisma/client';
import request from 'supertest';

import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  process.env.DATABASE_URL ??
  'postgresql://storageos:storageos@localhost:5432/storageos?schema=public';

/**
 * Recordatorios de impago: un tenant con la suscripción `past_due` y muchos
 * días de impago recibe los recordatorios de uno en uno (un paso por día, con
 * los días configurados entre ellos) y se suspende al final. Idempotente.
 */
describe('Dunning del SaaS (e2e)', () => {
  let app: INestApplication;
  let auth: { Authorization: string };
  let tenantId: string;

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();

    const owner = await registerVerifiedUser(app, 'dunning');
    tenantId = owner.tenantId;

    const admin = await seedSuperAdmin('dunning');
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password });
    auth = { Authorization: `Bearer ${login.body.accessToken}` };

    // Marcar la suscripción como past_due con el periodo vencido hace 25 días.
    const prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    try {
      const overdue = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000);
      await prisma.tenantSubscription.update({
        where: { tenantId },
        data: { status: 'past_due', currentPeriodEnd: overdue, manualExtensionDays: 0 },
      });
      // El escalado solo actúa sobre tenants operando (no en prueba).
      await prisma.tenant.update({ where: { id: tenantId }, data: { status: 'active' } });
    } finally {
      await prisma.$disconnect();
    }
  });

  afterAll(async () => {
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('recuerda y suspende al moroso paso a paso; idempotente', async () => {
    // Activar (recordatorios a 3 y 10 días, suspensión a 21) y hacer como si
    // llevara activado mucho tiempo: si no, el impago cuenta desde hoy.
    await request(app.getHttpServer())
      .put('/admin/platform-dunning/settings')
      .set(auth)
      .send({ enabled: true, reminder1Days: 3, reminder2Days: 10, suspendDays: 21 })
      .expect(200);
    const prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    const DAY = 24 * 60 * 60 * 1000;
    const dunning = app.get(PlatformDunningService);
    const stepsOf = async () =>
      (
        await prisma.platformDunningEvent.findMany({
          where: { tenantId, step: { in: ['reminder_1', 'reminder_2', 'suspend'] } },
        })
      )
        .map((e) => e.step)
        .sort();
    try {
      await prisma.platformDunningSettings.updateMany({
        data: { enabledAt: new Date('2020-01-01') },
      });
      // 25 días de impago supera los tres umbrales, pero solo sale el primer
      // recordatorio (antes salían los dos y la suspensión a la vez).
      const run1 = await request(app.getHttpServer()).post('/admin/platform-dunning/run').set(auth);
      expect(run1.status).toBe(201);
      expect(run1.body.evaluated).toBeGreaterThanOrEqual(1);
      expect(await stepsOf()).toEqual(['reminder_1']);
      // Repetir el mismo día no hace nada.
      await request(app.getHttpServer()).post('/admin/platform-dunning/run').set(auth);
      expect(await stepsOf()).toEqual(['reminder_1']);
      // Siete días después, el segundo; once más tarde, la suspensión.
      const now = Date.now();
      await dunning.run(new Date(now + 7 * DAY));
      expect(await stepsOf()).toEqual(['reminder_1', 'reminder_2']);
      await dunning.run(new Date(now + 18 * DAY));
      expect(await stepsOf()).toEqual(['reminder_1', 'reminder_2', 'suspend']);
      const detail = await request(app.getHttpServer()).get(`/admin/tenants/${tenantId}`).set(auth);
      expect(detail.body.status).toBe('suspended');
      // Re-ejecutar no repite pasos del mismo impago.
      await dunning.run(new Date(now + 19 * DAY));
      expect(await stepsOf()).toHaveLength(3);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('en Stripe cuenta desde el cobro que falló (inicio del periodo), no desde su fin', async () => {
    const owner = await registerVerifiedUser(app, 'dunningstripe');
    const prisma = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    const DAY = 24 * 60 * 60 * 1000;
    try {
      // Stripe ya avanzó el periodo al que no se pudo cobrar: empezó hace 5 días
      // y acaba dentro de 25. Antes, «días de impago» salía negativo.
      await prisma.tenantSubscription.update({
        where: { tenantId: owner.tenantId },
        data: {
          status: 'past_due',
          billingMode: 'stripe',
          stripeSubscriptionId: `sub_dunning_${Date.now()}`,
          currentPeriodStart: new Date(Date.now() - 5 * DAY),
          currentPeriodEnd: new Date(Date.now() + 25 * DAY),
          manualExtensionDays: 0,
        },
      });
      await prisma.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });
      await request(app.getHttpServer()).post('/admin/platform-dunning/run').set(auth).expect(201);
      const events = await prisma.platformDunningEvent.findMany({
        where: { tenantId: owner.tenantId, step: { in: ['reminder_1', 'reminder_2', 'suspend'] } },
      });
      // 5 días: primer recordatorio (3), aún no el segundo (10) ni la suspensión (21).
      expect(events.map((e) => e.step)).toEqual(['reminder_1']);
    } finally {
      await prisma.$disconnect();
    }
  });
});
