import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const SUPER_EMAIL = 'admin-rolesep-super@storageos.local';
const SUPPORT_EMAIL = 'admin-rolesep-support@storageos.local';

/** Login del super admin → access token. */
async function login(app: INestApplication, email: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/admin/auth/login')
    .send({ email, password: 'AdminTest!23' });
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`login fallo: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.accessToken as string;
}

describe('Admin: separación de roles superadmin/support + revocación (e2e)', () => {
  let app: INestApplication;
  let adminClient: PrismaClient;
  let superToken: string;
  let supportToken: string;
  let supportId: string;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    adminClient = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await adminClient.superAdmin.deleteMany({
      where: { email: { in: [SUPER_EMAIL, SUPPORT_EMAIL] } },
    });
    const passwordHash = await argonHash('AdminTest!23');
    await adminClient.superAdmin.create({
      data: { email: SUPER_EMAIL, passwordHash, fullName: 'Super', role: 'superadmin' },
    });
    const support = await adminClient.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Support', role: 'support' },
    });
    supportId = support.id;
    app = await createTestApp();
    superToken = await login(app, SUPER_EMAIL);
    supportToken = await login(app, SUPPORT_EMAIL);
  });

  afterAll(async () => {
    await app.close();
    await adminClient.superAdmin.deleteMany({
      where: { email: { in: [SUPER_EMAIL, SUPPORT_EMAIL] } },
    });
    await adminClient.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('el rol support NO puede ejecutar acciones destructivas/de dinero (403), el superadmin sí las ve', async () => {
    const owner = await registerVerifiedUser(app, 'rolesep');

    // support → anonymize = 403 insufficient_super_admin_role.
    const anon = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/anonymize`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ reason: 'intento no autorizado' });
    expect(anon.status).toBe(403);
    expect(anon.body.code).toBe('insufficient_super_admin_role');

    // support → suspend = 403.
    const susp = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/suspend`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ reason: 'x' });
    expect(susp.status).toBe(403);

    // support → entrar con cambios = 403 (solo lectura sí: impersonation-improvements).
    const imp = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/impersonate`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ reason: 'intento con cambios', readOnly: false });
    expect(imp.status).toBe(403);
    expect(imp.body.code).toBe('insufficient_super_admin_role');

    // support → activar features de pago (palanca de plan) = 403.
    const feats = await request(app.getHttpServer())
      .put(`/admin/tenants/${owner.tenantId}/features`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ overrides: [{ feature: 'ai_assistant', enabled: true }] });
    expect(feats.status).toBe(403);
    expect(feats.body.code).toBe('insufficient_super_admin_role');

    // support → cerrar sesiones de un usuario del tenant = 403.
    const revoke = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/revoke-sessions`)
      .set('Authorization', `Bearer ${supportToken}`);
    expect(revoke.status).toBe(403);
    expect(revoke.body.code).toBe('insufficient_super_admin_role');

    // support → activar manualmente el email de un usuario (bypass de
    // verificación de propiedad del correo) = 403.
    const verifyEmail = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/verify-email`)
      .set('Authorization', `Bearer ${supportToken}`);
    expect(verifyEmail.status).toBe(403);
    expect(verifyEmail.body.code).toBe('insufficient_super_admin_role');

    // support → reactivar un usuario (deshacer una desactivación de
    // seguridad, simétrico a deactivate que ya era superadmin-only) = 403.
    const reactivateUser = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/reactivate`)
      .set('Authorization', `Bearer ${supportToken}`);
    expect(reactivateUser.status).toBe(403);
    expect(reactivateUser.body.code).toBe('insufficient_super_admin_role');

    // support → extender el trial (single) = 403.
    const ext = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/extend-trial`)
      .set('Authorization', `Bearer ${supportToken}`)
      .send({ days: 7, reason: 'x' });
    expect(ext.status).toBe(403);
    expect(ext.body.code).toBe('insufficient_super_admin_role');

    // support → activar el dominio propio (white-label = feature de pago) = 403.
    const domain = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/custom-domain/verify`)
      .set('Authorization', `Bearer ${supportToken}`);
    expect(domain.status).toBe(403);
    expect(domain.body.code).toBe('insufficient_super_admin_role');

    // support → revocar una sesión de impersonación: solo las que abrió él
    // (las de otro dan 403, ver admin-tenants-improvements-2); una que no
    // existe, 404.
    const revokeImp = await request(app.getHttpServer())
      .post('/admin/impersonation-logs/00000000-0000-0000-0000-000000000000/revoke')
      .set('Authorization', `Bearer ${supportToken}`);
    expect(revokeImp.status).toBe(404);

    // support SÍ puede LEER (la lectura no está restringida).
    const read = await request(app.getHttpServer())
      .get('/admin/tenants/at-risk')
      .set('Authorization', `Bearer ${supportToken}`);
    expect(read.status).toBe(200);

    // superadmin sí puede suspender (dominio propio del rol).
    const superSusp = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/suspend`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ reason: 'test' });
    expect(superSusp.status).toBe(200);
  });

  it('support tampoco toca la configuración de cobro, la web ni las colas; los cambios quedan auditados', async () => {
    const owner = await registerVerifiedUser(app, 'rolesepcfg');
    const blocked: Array<[method: 'post' | 'put' | 'patch', path: string]> = [
      ['put', '/admin/platform-sepa/settings'],
      ['post', '/admin/platform-sepa/remittances'],
      ['post', '/admin/platform-sepa/remittances/00000000-0000-0000-0000-000000000000/confirm'],
      ['post', '/admin/platform-sepa/remittance-items/00000000-0000-0000-0000-000000000000/bounce'],
      ['put', '/admin/platform-dunning/settings'],
      ['post', '/admin/platform-dunning/run'],
      ['put', '/admin/platform-billing/settings'],
      ['post', '/admin/platform-invoices/issue'],
      ['post', '/admin/platform/banners'],
      ['put', '/admin/platform/legal/terms'],
      ['put', '/admin/platform-alerts'],
      ['post', '/admin/queues/email/clean-failed'],
      ['post', '/admin/queues/email/retry-failed'],
      ['post', '/admin/webhooks-cleanup/run'],
      ['post', '/admin/super-admins'],
      ['patch', `/admin/tenants/${owner.tenantId}`],
    ];
    for (const [method, path] of blocked) {
      const res = await request(app.getHttpServer())
        [method](path)
        .set('Authorization', `Bearer ${supportToken}`)
        .send({});
      expect({ path, status: res.status, code: res.body.code }).toEqual({
        path,
        status: 403,
        code: 'insufficient_super_admin_role',
      });
    }

    // El superadmin sí; y el cambio queda en el registro con lo que decía.
    const since = new Date(Date.now() - 5000);
    const banner = await request(app.getHttpServer())
      .post('/admin/platform/banners')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ message: 'Prueba', level: 'info', enabled: false })
      .expect(201);
    await adminClient.platformBanner.delete({ where: { id: banner.body.id } });
    let row = null;
    for (let i = 0; i < 20 && !row; i++) {
      row = await adminClient.superAdminAuditLog.findFirst({
        where: { action: 'admin.platform.banner_created', occurredAt: { gte: since } },
        include: { superAdmin: { select: { email: true } } },
      });
      if (!row) await new Promise((r) => setTimeout(r, 100));
    }
    expect(row?.superAdmin?.email).toBe(SUPER_EMAIL);
    // El banner es un mensaje a todos los clientes: queda qué decía (no lleva nada sensible).
    expect(row?.changes).toMatchObject({
      fields: ['message', 'level', 'enabled'],
      values: { message: 'Prueba', level: 'info', enabled: false },
      result: { message: 'Prueba' },
    });
    expect(row?.targetId).toEqual(expect.any(String));
  });

  it('desactivar un super admin invalida su access token vivo de inmediato', async () => {
    // El token del support funciona para leer ahora.
    const before = await request(app.getHttpServer())
      .get('/admin/tenants/at-risk')
      .set('Authorization', `Bearer ${supportToken}`);
    expect(before.status).toBe(200);

    // El superadmin lo desactiva.
    await adminClient.superAdmin.update({ where: { id: supportId }, data: { isActive: false } });

    // El mismo token ya no vale (antes seguía vivo hasta expirar).
    const after = await request(app.getHttpServer())
      .get('/admin/tenants/at-risk')
      .set('Authorization', `Bearer ${supportToken}`);
    expect(after.status).toBe(401);
  });

  it('degradar a un superadmin a support le quita las acciones destructivas YA (rol leído de BD, no del JWT)', async () => {
    const email = 'role-demote-e2e@storageos.local';
    await adminClient.superAdmin.deleteMany({ where: { email } });
    const demoted = await adminClient.superAdmin.create({
      data: {
        email,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Demote',
        role: 'superadmin',
      },
    });
    const token = await login(app, email);
    const owner = await registerVerifiedUser(app, 'role-demote');

    await adminClient.superAdmin.update({ where: { id: demoted.id }, data: { role: 'support' } });

    // El token sigue diciendo `superadmin`, pero la BD manda.
    const res = await request(app.getHttpServer())
      .post(`/admin/tenants/${owner.tenantId}/suspend`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'test' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('insufficient_super_admin_role');

    await adminClient.superAdmin.delete({ where: { id: demoted.id } });
  });

  it('login de un super admin desactivado: con contraseña incorrecta da 401 (no revela que la cuenta existe)', async () => {
    const email = 'disabled-login-e2e@storageos.local';
    await adminClient.superAdmin.deleteMany({ where: { email } });
    await adminClient.superAdmin.create({
      data: {
        email,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Disabled',
        role: 'support',
        isActive: false,
      },
    });
    // Antes: 403 account_disabled sin comprobar la contraseña → enumeración.
    const wrong = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email, password: 'incorrecta-123' });
    expect(wrong.status).toBe(401);
    // Con la contraseña correcta sí se informa de que está desactivada.
    const right = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email, password: 'AdminTest!23' });
    expect(right.status).toBe(403);
    expect(right.body.code).toBe('account_disabled');
    await adminClient.superAdmin.deleteMany({ where: { email } });
  });
});
