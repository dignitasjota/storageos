import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { AdminTenantLifecycleService } from '../src/modules/admin/admin-tenant-lifecycle.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-anonymize-safeguards@storageos.local';
const DAY = 86_400_000;

/** Salvaguardas de «Anonimizar un tenant» (panel admin), comprobadas en el servidor. */
describe('Admin: salvaguardas al anonimizar un tenant (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let adminId: string;
  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${token}` });
  const anonymize = (tenantId: string, body: Record<string, unknown>) =>
    http()
      .post(`/admin/tenants/${tenantId}/anonymize`)
      .set(admin())
      .send({ reason: 'Derecho al olvido', exported: true, ...body });

  /** El tenant sigue como estaba: ni borrado, ni programado, ni dado de baja. */
  async function expectUntouched(tenantId: string): Promise<void> {
    const t = await db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    expect(t.deletedAt).toBeNull();
    expect(t.anonymizeScheduledAt).toBeNull();
    expect(t.status).not.toBe('cancelled');
  }

  async function addExport(tenantId: string, finishedAt: Date, status = 'done'): Promise<void> {
    await db.tenantDataExport.create({
      data: { tenantId, superAdminId: adminId, status, finishedAt },
    });
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    const a = await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Salvaguardas',
        role: 'superadmin',
      },
    });
    adminId = a.id;
    app = await createTestApp();
    token = (
      await http().post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken as string;
  });

  afterAll(async () => {
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('exige el identificador del tenant, comprobado en el servidor', async () => {
    const owner = await registerVerifiedUser(app, 'anonslug');
    await addExport(owner.tenantId, new Date());
    await anonymize(owner.tenantId, { graceDays: 0 }).expect(400);
    const wrong = await anonymize(owner.tenantId, { graceDays: 0, confirmSlug: 'otro' }).expect(
      400,
    );
    expect(wrong.body.code).toBe('confirm_slug_mismatch');
    await expectUntouched(owner.tenantId);
  });

  it('no anonimiza el negocio propio de la plataforma ni la cuenta de demostración', async () => {
    const own = await registerVerifiedUser(app, 'anonown');
    const demo = await registerVerifiedUser(app, 'anondemo');
    await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: [DEMO_TENANT_TAG] } });
    const billing =
      (await db.platformBillingSettings.findFirst()) ??
      (await db.platformBillingSettings.create({ data: {} }));
    const previous = billing.ownTenantId;
    await db.platformBillingSettings.update({
      where: { id: billing.id },
      data: { ownTenantId: own.tenantId },
    });
    try {
      for (const [target, code] of [
        [own, 'own_tenant'],
        [demo, 'demo_tenant'],
      ] as const) {
        for (const graceDays of [0, 30]) {
          const res = await anonymize(target.tenantId, {
            confirmSlug: target.slug,
            graceDays,
            force: true,
          }).expect(409);
          expect(res.body.code).toBe(code);
        }
        await expectUntouched(target.tenantId);
        const preview = await http()
          .get(`/admin/tenants/${target.tenantId}/anonymize-preview`)
          .set(admin())
          .expect(200);
        expect(preview.body.blocked.code).toBe(code);
      }

      // Una programada de antes tampoco se ejecuta.
      await db.tenant.update({
        where: { id: own.tenantId },
        data: { anonymizeScheduledAt: new Date(Date.now() - DAY), anonymizeScheduledBy: adminId },
      });
      await app.get(AdminTenantLifecycleService).runDueAnonymizations();
      const t = await db.tenant.findUniqueOrThrow({ where: { id: own.tenantId } });
      expect(t.deletedAt).toBeNull();
    } finally {
      await db.platformBillingSettings.update({
        where: { id: billing.id },
        data: { ownTenantId: previous },
      });
    }
  });

  it('pide una exportación reciente o forzarlo', async () => {
    const owner = await registerVerifiedUser(app, 'anonexport');
    const body = { confirmSlug: owner.slug, graceDays: 0 };
    const none = await anonymize(owner.tenantId, body).expect(409);
    expect(none.body.code).toBe('export_required');
    // Ni una antigua ni una fallida cuentan.
    await addExport(owner.tenantId, new Date(Date.now() - 8 * DAY));
    await addExport(owner.tenantId, new Date(), 'failed');
    await anonymize(owner.tenantId, body).expect(409);
    await expectUntouched(owner.tenantId);

    await addExport(owner.tenantId, new Date(Date.now() - DAY));
    await anonymize(owner.tenantId, body).expect(200);
    const t = await db.tenant.findUniqueOrThrow({ where: { id: owner.tenantId } });
    expect(t.deletedAt).not.toBeNull();
  });

  it('sin indicar días deja 7 de gracia; con force no exige exportación', async () => {
    const owner = await registerVerifiedUser(app, 'anongrace');
    const res = await anonymize(owner.tenantId, { confirmSlug: owner.slug, force: true }).expect(
      200,
    );
    const scheduled = new Date(res.body.scheduledFor as string).getTime();
    expect(scheduled).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(scheduled).toBeLessThan(Date.now() + 8 * DAY);
    const t = await db.tenant.findUniqueOrThrow({ where: { id: owner.tenantId } });
    expect(t.deletedAt).toBeNull();
  });
});
