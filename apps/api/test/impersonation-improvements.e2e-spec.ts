import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { scopedUser } from './helpers/scoped-user';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });
const REASON = 'Motivo interno que el negocio no ve';

describe('Impersonación: lista cerrada, rol soporte y accesos visibles (e2e)', () => {
  let app: INestApplication;
  let owner: VerifiedUser;
  let other: VerifiedUser;
  let superAdmin: { id: string; auth: { Authorization: string } };
  let support: { id: string; auth: { Authorization: string } };
  let previousDemo: string | null = null;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function adminLogin(prefix: string, role: 'superadmin' | 'support') {
    const admin = await seedSuperAdmin(prefix);
    await db.superAdmin.update({ where: { id: admin.id }, data: { role } });
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
    return { id: admin.id, auth: bearer(login.body.accessToken as string) };
  }

  async function impersonate(tenantId: string, readOnly: boolean, auth: { Authorization: string }) {
    const res = await http()
      .post(`/admin/tenants/${tenantId}/impersonate`)
      .set(auth)
      .send({ reason: REASON, readOnly })
      .expect(200);
    return bearer(res.body.accessToken as string);
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    superAdmin = await adminLogin('imp-mej-super', 'superadmin');
    support = await adminLogin('imp-mej-support', 'support');
    owner = await registerVerifiedUser(app, 'imp-mej');
    other = await registerVerifiedUser(app, 'imp-mej-otro');
    await setTenantPlan(owner.slug, 'pro');
    previousDemo = (await db.platformSalesSettings.findFirst())?.demoTenantId ?? null;
  }, 120_000);

  afterAll(async () => {
    await db.platformSalesSettings.updateMany({ data: { demoTenantId: previousDemo } });
    await db.$disconnect();
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('el rol soporte entra solo en solo lectura, con motivo, y corta sus sesiones', async () => {
    const url = `/admin/tenants/${owner.tenantId}/impersonate`;
    const writing = await http()
      .post(url)
      .set(support.auth)
      .send({ reason: REASON, readOnly: false })
      .expect(403);
    expect(writing.body.code).toBe('insufficient_super_admin_role');
    await http().post(url).set(support.auth).send({ readOnly: true }).expect(400);

    const session = await impersonate(owner.tenantId, true, support.auth);
    await http().get('/customers').set(session).expect(200);
    const write = await http()
      .post('/customers')
      .set(session)
      .send({ customerType: 'individual', firstName: 'No', lastName: 'Debe' })
      .expect(403);
    expect(write.body.code).toBe('impersonation_read_only');
    // Lo que el solo lectura prohíbe: los códigos de acceso.
    const secret = await http()
      .get('/dashboard/today/desk/customers/00000000-0000-4000-8000-000000000000/access')
      .set(session)
      .expect(403);
    expect(secret.body.code).toBe('not_allowed_while_impersonating');

    // No corta las de otra persona; las suyas sí.
    const others = await impersonate(owner.tenantId, true, superAdmin.auth);
    const logs = await http()
      .get(`/admin/impersonation-logs?tenantId=${owner.tenantId}&superAdminId=${superAdmin.id}`)
      .set(support.auth)
      .expect(200);
    await http()
      .post(`/admin/impersonation-logs/${logs.body.items[0].id}/revoke`)
      .set(support.auth)
      .expect(403);
    const closed = await http()
      .post('/admin/impersonation-logs/revoke-all')
      .set(support.auth)
      .expect(200);
    expect(closed.body.closed).toBe(1);
    await http().get('/customers').set(session).expect(401);
    await http().get('/customers').set(others).expect(200);
  });

  it('«Cortar todas» corta las de todos los negocios, pero no la demostración', async () => {
    await db.platformSalesSettings.updateMany({ data: { demoTenantId: other.tenantId } });
    if ((await db.platformSalesSettings.count()) === 0) {
      await db.platformSalesSettings.create({ data: { demoTenantId: other.tenantId } });
    }
    const real = await impersonate(owner.tenantId, true, superAdmin.auth);
    const demo = await impersonate(other.tenantId, false, superAdmin.auth);
    // La demo con cambios sigue pudiendo usar lo que enseñan los comerciales.
    const pin = await http().post('/access/temporary').set(demo).send({});
    expect(pin.body.code).not.toBe('not_allowed_while_impersonating');

    await http().post('/admin/impersonation-logs/revoke-all').set(superAdmin.auth).expect(200);
    await http().get('/customers').set(real).expect(401);
    await http().get('/customers').set(demo).expect(200);

    // En la demo no hay «accesos del soporte» que enseñar.
    const list = await http()
      .get('/settings/support-access')
      .set(bearer(other.accessToken))
      .expect(200);
    expect(list.body.items).toEqual([]);
    await db.platformSalesSettings.updateMany({ data: { demoTenantId: previousDemo } });
  });

  it('el propietario ve cuándo entró soporte y qué cambió, sin motivo ni IP', async () => {
    await db.impersonationLog.deleteMany({
      where: { tenantId: { in: [owner.tenantId, other.tenantId] } },
    });
    const session = await impersonate(owner.tenantId, false, superAdmin.auth);
    // Una ruta permitida funciona de verdad (la lista casa con la aplicación).
    await http()
      .post('/customers')
      .set(session)
      .send({ customerType: 'individual', firstName: 'Ana', lastName: 'Soporte' })
      .expect(201);
    const invite = await http().post('/invitations').set(session).send({}).expect(403);
    expect(invite.body.code).toBe('not_allowed_while_impersonating');
    await http().post('/impersonation/end').set(session).expect(204);
    await impersonate(owner.tenantId, true, support.auth);

    const res = await http()
      .get('/settings/support-access')
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(res.body.items).toHaveLength(2);
    const [readOnly, writing] = res.body.items;
    expect(readOnly).toMatchObject({ readOnly: true, endedAt: null, changesCount: 0 });
    expect(writing.readOnly).toBe(false);
    expect(writing.endedAt).not.toBeNull();
    expect(writing.changes.map((c: { action: string }) => c.action)).toContain('customer.created');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(REASON);
    expect(raw).not.toContain(superAdmin.id);
    expect(raw).not.toContain('ipAddress');
    expect(raw).not.toContain('127.0.0.1');

    // Solo lo suyo, y solo quien configura la cuenta.
    const foreign = await http()
      .get('/settings/support-access')
      .set(bearer(other.accessToken))
      .expect(200);
    expect(foreign.body.items).toEqual([]);
    const staff = await scopedUser(app, owner, { role: 'staff', facilityIds: [], tag: 'imp-mej' });
    await http().get('/settings/support-access').set(staff).expect(403);
  });
});
