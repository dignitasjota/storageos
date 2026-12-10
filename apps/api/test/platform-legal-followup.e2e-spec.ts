import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** Qué ha cambiado, quién falta por aceptar, recordatorios y coherencia. */
describe('Seguimiento de los textos legales (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let admin: { Authorization: string };
  let signs: VerifiedUser;
  let missing: VerifiedUser;
  let demo: VerifiedUser;
  let gone: VerifiedUser;
  let versionId: string;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const save = (slug: string, content: string, extra: Record<string, unknown> = {}) =>
    http()
      .put(`/admin/platform/legal/${slug}`)
      .set(admin)
      .send({ title: 'Texto', content, ...extra })
      .expect(200);
  const base = () => `/admin/platform/legal/terms/versions/${versionId}`;
  const acceptances = async () =>
    (await http().get(`${base()}/acceptances`).set(admin).expect(200)).body;

  async function reset() {
    await db.platformLegalAcceptance.deleteMany();
    await db.platformLegalVersion.deleteMany();
    await db.platformLegalDocument.deleteMany();
    await db.securityAlertState.deleteMany({ where: { kind: 'legal_reminder' } });
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    await cleanupSuperAdmins();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await reset();
    app = await createTestApp();
    const superAdmin = await seedSuperAdmin('legalfollow');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: superAdmin.email, password: superAdmin.password });
    admin = bearer(login.body.accessToken as string);
    signs = await registerVerifiedUser(app, 'legalsigns');
    missing = await registerVerifiedUser(app, 'legalmissing');
    demo = await registerVerifiedUser(app, 'legaldemo');
    gone = await registerVerifiedUser(app, 'legalgone');
    await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: ['demo'] } });
    await db.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
  });

  afterAll(async () => {
    await reset();
    await app.close();
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('enseña el texto que se tenía aceptado para ver qué ha cambiado', async () => {
    await save('terms', '# Términos\n\nTexto nuevo que hay que aceptar.', { notifyTenants: true });
    const pending = await http()
      .get('/platform-legal-pending')
      .set(bearer(signs.accessToken))
      .expect(200);
    versionId = pending.body[0].id;
    const text = await http()
      .get(`/platform-legal-pending/${versionId}`)
      .set(bearer(signs.accessToken))
      .expect(200);
    expect(text.body.content).toContain('Texto nuevo');
    expect(text.body.previous.basis).toBe('accepted');
    expect(text.body.previous.content).toContain('Información del prestador');
    await http()
      .post(`/platform-legal-pending/${versionId}/accept`)
      .set(bearer(signs.accessToken))
      .expect(204);
  });

  it('dice quién ha aceptado y quién falta, sin la demo ni las bajas', async () => {
    const data = await acceptances();
    expect(data.requested).toBe(true);
    const ids = data.rows.map((r: { tenantId: string }) => r.tenantId);
    expect(ids).not.toContain(demo.tenantId);
    expect(ids).not.toContain(gone.tenantId);
    const row = (id: string) => data.rows.find((r: { tenantId: string }) => r.tenantId === id);
    expect(row(signs.tenantId)).toMatchObject({ status: 'accepted' });
    expect(row(signs.tenantId).acceptedBy).toContain(signs.email);
    expect(row(missing.tenantId)).toMatchObject({
      status: 'pending',
      recipients: 1,
      lastReminderAt: null,
    });
    const csv = await http().get(`${base()}/acceptances/export`).set(admin).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('Pendiente');
    expect(csv.text).toContain(signs.email);
  });

  it('recuerda a quien falta y no repite en 7 días', async () => {
    const first = await http()
      .post(`${base()}/remind`)
      .set(admin)
      .send({ tenantIds: [missing.tenantId, signs.tenantId, demo.tenantId] })
      .expect(200);
    expect(first.body).toEqual({ tenants: 1, emails: 1, skipped: [] });
    const mail = await waitForEmail(missing.email, { subjectIncludes: 'Recordatorio' });
    expect(mail.Text).toContain(`/legal/version/${versionId}`);

    const again = await http()
      .post(`${base()}/remind`)
      .set(admin)
      .send({ tenantIds: [missing.tenantId] })
      .expect(200);
    expect(again.body.tenants).toBe(0);
    expect(again.body.skipped).toMatchObject([
      { tenantId: missing.tenantId, reason: 'recently_reminded' },
    ]);
    const row = (await acceptances()).rows.find(
      (r: { tenantId: string }) => r.tenantId === missing.tenantId,
    );
    expect(row.lastReminderAt).not.toBeNull();
    expect(row.remindableFrom).not.toBeNull();
  });

  it('no recuerda una petición retirada o sustituida', async () => {
    await save('terms', '# Términos\n\nOtra petición posterior distinta.', { notifyTenants: true });
    expect((await acceptances()).requested).toBe(false);
    const res = await http().post(`${base()}/remind`).set(admin).send({}).expect(409);
    expect(res.body.code).toBe('legal_version_not_requested');
  });

  it('avisa de los servicios en uso que los textos no nombran', async () => {
    const website =
      (await db.platformWebsite.findFirst()) ?? (await db.platformWebsite.create({ data: {} }));
    await db.platformWebsite.update({
      where: { id: website.id },
      data: { seo: { ga4MeasurementId: 'G-ABCDEF1234' } },
    });
    try {
      await save('privacy', '# Privacidad\n\nUn texto que no nombra ningún proveedor.');
      await save('cookies', '# Cookies\n\nUsamos Google Analytics con tu permiso.');
      const res = await http().get('/admin/platform/legal-coherence').set(admin).expect(200);
      const analytics = res.body.find((i: { service: string }) => i.service === 'analytics');
      expect(analytics.missingIn).toEqual(['privacy']);
      // Solo avisa: el texto sigue como estaba.
      const doc = await http().get('/platform-legal/privacy').expect(200);
      expect(doc.body.content).not.toContain('Analytics');
    } finally {
      await db.platformWebsite.update({ where: { id: website.id }, data: { seo: {} } });
    }
  });
});
