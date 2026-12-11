import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ID = '00000000-0000-4000-8000-000000000000';
const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });

describe('Impersonación: límites y cierre (e2e)', () => {
  let app: INestApplication;
  let owner: VerifiedUser;
  let adminAuth: { Authorization: string };
  let previousDemo: string | null = null;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function adminLogin(prefix: string) {
    const admin = await seedSuperAdmin(prefix);
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
    const cookies = ([] as string[]).concat(login.headers['set-cookie'] ?? []);
    return {
      id: admin.id,
      auth: bearer(login.body.accessToken as string),
      cookie: cookies.find((c) => c.startsWith('super_admin_refresh='))!.split(';')[0]!,
    };
  }

  async function impersonate(
    tenantId: string,
    readOnly: boolean,
    auth = adminAuth,
    reason = 'Revisar una incidencia',
  ) {
    const res = await http()
      .post(`/admin/tenants/${tenantId}/impersonate`)
      .set(auth)
      .send({ reason, readOnly })
      .expect(200);
    return bearer(res.body.accessToken as string);
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    app = await createTestApp();
    adminAuth = (await adminLogin('imp-limits')).auth;
    owner = await registerVerifiedUser(app, 'imp-limits');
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

  it('con cambios, la lista de «nunca» no se salta con mayúsculas ni barra final', async () => {
    const imp = await impersonate(owner.tenantId, false);
    for (const path of [
      '/invitations',
      '/Invitations',
      '/INVITATIONS/',
      '/settings/Api-keys',
      '/Settings/Webhooks',
      `/users/${ID}/Transfer-ownership`,
      '/Me/push/subscribe',
      '/settings/saas-billing/Change-plan',
      `/Customers/${ID}/Portal-link`,
    ]) {
      const res = await http().post(path).set(imp).send({});
      expect({ path, status: res.status, code: res.body.code }).toEqual({
        path,
        status: 403,
        code: 'not_allowed_while_impersonating',
      });
    }
  });

  it('con cambios no acepta propuestas, no aplica cupones, no crea accesos ni manda enlaces', async () => {
    const imp = await impersonate(owner.tenantId, false);
    // Todas son rutas reales: el guard solo actúa si la ruta existe (si no, 404).
    for (const path of [
      `/settings/saas-billing/offers/${ID}/accept`,
      '/settings/saas-billing/coupon',
      '/access/credentials',
      '/Access/Credentials/',
      '/access/credentials/face',
      `/access/credentials/${ID}/rotate`,
      '/access/temporary',
      '/access/door/visitor-pin',
      `/access/customers/${ID}/resend`,
      `/collections/${ID}/pickups/${ID}/approve`,
      `/units/${ID}/cession`,
      '/access/devices',
      `/access/devices/${ID}/open`,
      `/access/devices/${ID}/regenerate-api-key`,
      '/cameras/devices',
      `/cameras/devices/${ID}/regenerate-token`,
      '/contracts/bulk/request-signature',
      `/contracts/${ID}/request-signature`,
      `/contracts/${ID}/renewal-offer`,
      `/contracts/${ID}/annexes`,
      `/contracts/${ID}/annexes/${ID}/resend`,
      `/contracts/${ID}/payment-deadline`,
      '/sepa/mandates',
      `/sepa/mandates/${ID}/signing-link`,
      `/settings/redsys/invoices/${ID}/redirect`,
      '/settings/gocardless/mandate/start',
      '/dashboard/onboarding/test-run',
      '/business-reminders/settings/calendar',
      '/ai/chat',
      `/support/tickets/${ID}/rating`,
    ]) {
      const res = await http().post(path).set(imp).send({});
      expect({ path, status: res.status, code: res.body.code }).toEqual({
        path,
        status: 403,
        code: 'not_allowed_while_impersonating',
      });
    }
    // Ampliar el plazo sin avisar al inquilino no manda ningún enlace.
    const quiet = await http()
      .post(`/contracts/${ID}/payment-deadline`)
      .set(imp)
      .send({ days: 1, notifyCustomer: false });
    expect(quiet.status).toBe(404);
    // El resto del trabajo de soporte sigue igual.
    await http()
      .post('/customers')
      .set(imp)
      .send({ customerType: 'individual', firstName: 'Ana', lastName: 'Soporte' })
      .expect(201);
  });

  it('no ve códigos ni tarjetas, tampoco en solo lectura', async () => {
    const own = bearer(owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken);
    await createFacilityWithUnits(app, owner.accessToken);
    const created = await http()
      .post('/access/credentials')
      .set(own)
      .send({ customerId, method: 'rfid', rfidUid: 'AABBCC1122', allFacilities: true });
    expect(created.status).toBe(201);

    for (const readOnly of [true, false]) {
      const imp = await impersonate(owner.tenantId, readOnly);
      const desk = await http()
        .get(`/dashboard/today/desk/customers/${customerId}/access`)
        .set(imp);
      expect(desk.status).toBe(403);
      expect(desk.body.code).toBe('not_allowed_while_impersonating');
      const list = await http().get('/access/credentials').set(imp).expect(200);
      expect(JSON.stringify(list.body)).not.toContain('AABBCC1122');
      expect(list.body[0].rfidUid).toBe('••••');
      const calendar = await http().get('/business-reminders/settings').set(imp).expect(200);
      expect(calendar.body.icsUrl).toBeNull();
    }
    const mine = await http().get('/access/credentials').set(own).expect(200);
    expect(mine.body[0].rfidUid).toBe('AABBCC1122');
    await http().get(`/dashboard/today/desk/customers/${customerId}/access`).set(own).expect(200);
  });

  it('no gasta ni marca como leído lo que es de la persona', async () => {
    await db.notification.create({
      data: { tenantId: owner.tenantId, type: 'test.notice', title: 'Aviso sin leer' },
    });
    const unread = async () =>
      (await http().get('/notifications').set(bearer(owner.accessToken)).expect(200)).body
        .unreadCount as number;
    const before = await unread();
    expect(before).toBeGreaterThan(0);
    for (const readOnly of [true, false]) {
      const imp = await impersonate(owner.tenantId, readOnly);
      await http().post('/notifications/read-all').set(imp).expect(204);
      await http().post('/support/platform-messages/read').set(imp).expect(204);
      await http().post(`/product-updates/${ID}/highlight-seen`).set(imp).expect(204);
    }
    expect(await unread()).toBe(before);
  });

  it('el aviso al propietario no lleva el motivo, sale una vez y queda apuntado', async () => {
    const t = await registerVerifiedUser(app, 'imp-notice');
    const secret = 'sospecha de fraude en las remesas';
    await impersonate(t.tenantId, false, adminAuth, secret);
    const mail = await waitForEmail(t.email, { subjectIncludes: 'ha entrado en tu cuenta' });
    expect(mail.Text).not.toContain(secret);
    expect(mail.Text).toContain('como muy tarde');
    await impersonate(t.tenantId, false, adminAuth, secret);
    let statuses: (string | null)[] = [];
    for (let i = 0; i < 50; i += 1) {
      const rows = await db.impersonationLog.findMany({
        where: { tenantId: t.tenantId },
        orderBy: { createdAt: 'asc' },
      });
      statuses = rows.map((r) => r.ownerNoticeStatus);
      if (statuses[0] === 'sent') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(statuses).toEqual(['sent', 'recent']);
    expect(
      await db.notification.count({ where: { tenantId: t.tenantId, type: 'support.access' } }),
    ).toBe(1);
  });

  it('«Salir» corta la sesión en el servidor, también en solo lectura', async () => {
    const imp = await impersonate(owner.tenantId, true);
    await http().get('/auth/me').set(imp).expect(200);
    await http().post('/impersonation/end').set(imp).expect(204);
    const after = await http().get('/auth/me').set(imp);
    expect(after.status).toBe(401);
    expect(after.body.code).toBe('impersonation_revoked');
    // Con la sesión del propietario no hace nada.
    await http().post('/impersonation/end').set(bearer(owner.accessToken)).expect(204);
    await http().get('/auth/me').set(bearer(owner.accessToken)).expect(200);
  });

  it('cerrar sesión en el panel admin corta las sesiones de soporte', async () => {
    const admin = await adminLogin('imp-logout');
    const imp = await impersonate(owner.tenantId, true, admin.auth);
    await http().post('/admin/auth/logout').set(admin.auth).set('Cookie', admin.cookie).expect(204);
    await http().get('/auth/me').set(imp).expect(401);
  });

  it('cerrar una sesión propia del panel admin también', async () => {
    const admin = await adminLogin('imp-close');
    const imp = await impersonate(owner.tenantId, true, admin.auth);
    const sessions = await http().get('/admin/auth/sessions').set(admin.auth).expect(200);
    await http().delete(`/admin/auth/sessions/${sessions.body[0].id}`).set(admin.auth).expect(204);
    await http().get('/auth/me').set(imp).expect(401);
  });

  it('un refresh reutilizado (sesión robada) corta lo que se abrió como soporte', async () => {
    const admin = await adminLogin('imp-reuse');
    const imp = await impersonate(owner.tenantId, true, admin.auth);
    const refresh = (userAgent: string) =>
      http().post('/admin/auth/refresh').set('Cookie', admin.cookie).set('User-Agent', userAgent);
    await refresh('navegador-propio').expect(200);
    await refresh('otro-navegador').expect(401);
    await http().get('/auth/me').set(imp).expect(401);
  });

  it('no se «corta» una sesión caducada', async () => {
    await impersonate(owner.tenantId, true);
    const session = await db.impersonationLog.findFirstOrThrow({
      where: { tenantId: owner.tenantId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    await db.impersonationLog.update({
      where: { id: session.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await http().post(`/admin/impersonation-logs/${session.id}/revoke`).set(adminAuth);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('already_expired');
  });

  it('sin propietario activo se dice; dado de baja, solo lectura', async () => {
    const t = await registerVerifiedUser(app, 'imp-noowner');
    await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'cancelled' } });
    const rw = await http()
      .post(`/admin/tenants/${t.tenantId}/impersonate`)
      .set(adminAuth)
      .send({ reason: 'Descargar sus datos', readOnly: false });
    expect(rw.status).toBe(400);
    expect(rw.body.code).toBe('tenant_cancelled_read_only');
    const ro = await impersonate(t.tenantId, true);
    await http().get('/customers').set(ro).expect(200);

    await db.user.updateMany({ where: { tenantId: t.tenantId }, data: { isActive: false } });
    const none = await http()
      .post(`/admin/tenants/${t.tenantId}/impersonate`)
      .set(adminAuth)
      .send({ reason: 'Descargar sus datos' });
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('tenant_without_owner');

    const short = await http()
      .post(`/admin/tenants/${owner.tenantId}/impersonate`)
      .set(adminAuth)
      .send({ reason: 'x' });
    expect(short.status).toBe(400);
  });

  it('el historial del negocio atribuye lo hecho al soporte, no al propietario', async () => {
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: 'Local historial',
    });
    const imp = await impersonate(owner.tenantId, false);
    await http().patch(`/facilities/${facilityId}`).set(imp).send({ city: 'Mislata' }).expect(200);
    const history = await http()
      .get(`/facilities/${facilityId}/history`)
      .set(bearer(owner.accessToken))
      .expect(200);
    expect(history.body.items[0].userName).toBe('Soporte de TrasterOS');
  });

  it('la cuenta de demostración abierta con cambios sigue enseñando los accesos', async () => {
    const demo = await registerVerifiedUser(app, 'imp-demo');
    await setTenantPlan(demo.slug, 'pro');
    await createFacilityWithUnits(app, demo.accessToken);
    const customerId = await createCustomer(app, demo.accessToken);
    const settings = await db.platformSalesSettings.findFirst();
    if (settings) {
      await db.platformSalesSettings.update({
        where: { id: settings.id },
        data: { demoTenantId: demo.tenantId },
      });
    } else {
      await db.platformSalesSettings.create({ data: { demoTenantId: demo.tenantId } });
    }
    const imp = await impersonate(demo.tenantId, false);
    const created = await http()
      .post('/access/credentials')
      .set(imp)
      .send({ customerId, method: 'pin', allFacilities: true });
    expect(created.status).toBe(201);
    expect(created.body.revealedSecret).toMatch(/^\d{6,8}$/);
    await http().get(`/dashboard/today/desk/customers/${customerId}/access`).set(imp).expect(200);
    // Lo de siempre sigue cerrado también en la demo.
    const invite = await http().post('/Invitations').set(imp).send({});
    expect(invite.body.code).toBe('not_allowed_while_impersonating');
    // En solo lectura no hay excepción.
    const ro = await impersonate(demo.tenantId, true);
    await http().get(`/dashboard/today/desk/customers/${customerId}/access`).set(ro).expect(403);
  });
});
