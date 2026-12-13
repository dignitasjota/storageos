import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, type SeededSuperAdmin, seedSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';
import { generateTotpCode } from './helpers/totp';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const CHROME_MAC_UPDATED = CHROME_MAC.replace('Chrome/130', 'Chrome/131');
const FIREFOX_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';
const HOME_IP = '198.51.100.10';

describe('Avisos de cuenta y registro con antes y después (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const login = (admin: SeededSuperAdmin, ip = HOME_IP, userAgent = CHROME_MAC) =>
    http()
      .post('/admin/auth/login')
      .set('X-Forwarded-For', ip)
      .set('User-Agent', userAgent)
      .send({ email: admin.email, password: admin.password });
  const tokenOf = async (admin: SeededSuperAdmin) => {
    const res = await login(admin).expect(200);
    return res.body.accessToken as string;
  };
  const notices = (recipientId: string, type?: string) =>
    db.superAdminNotification.findMany({
      where: { recipientId, ...(type ? { type } : {}) },
      orderBy: { createdAt: 'asc' },
    });
  const lastLog = (action: string, superAdminId: string) =>
    db.superAdminAuditLog.findFirstOrThrow({
      where: { action, superAdminId },
      orderBy: { occurredAt: 'desc' },
    });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupSuperAdmins();
    await db.$disconnect();
  });

  it('avisa al entrar desde un dispositivo o una IP nuevos, no al repetir', async () => {
    const admin = await seedSuperAdmin('notice-login');
    // La primera entrada solo aprende; actualizar el navegador no es otro equipo.
    await login(admin).expect(200);
    await login(admin, HOME_IP, CHROME_MAC_UPDATED).expect(200);
    expect(await notices(admin.id)).toEqual([]);

    await login(admin, '203.0.113.50').expect(200);
    await login(admin, HOME_IP, FIREFOX_WINDOWS).expect(200);
    const list = await notices(admin.id, 'account.new_login');
    expect(list.map((n) => n.title)).toEqual([
      'Entrada a tu cuenta desde una IP nueva',
      'Entrada a tu cuenta desde un dispositivo nuevo',
    ]);
    expect(list[0]!.body).toContain('203.0.113.50');
    expect(list[1]!.body).toContain('Firefox en Windows');
    const mail = await waitForEmail(admin.email, { subjectIncludes: 'IP nueva' });
    expect(mail.Text).toContain('203.0.113.50');

    // Sale en su campana.
    const token = await tokenOf(admin);
    const bell = await http().get('/admin/platform/notifications').set(bearer(token)).expect(200);
    expect(bell.body.map((n: { type: string }) => n.type)).toContain('account.new_login');
  });

  it('avisa de los cambios de contraseña y de verificación en dos pasos', async () => {
    const admin = await seedSuperAdmin('notice-2fa');
    const first = await tokenOf(admin);

    const setup = await http().post('/admin/auth/2fa/setup').set(bearer(first)).expect(200);
    const verify = await http()
      .post('/admin/auth/2fa/verify')
      .set(bearer(first))
      .send({ code: generateTotpCode(setup.body.secretBase32) })
      .expect(200);
    expect(await notices(admin.id, 'account.two_factor_changed')).toHaveLength(1);

    const pending = await login(admin).expect(200);
    const challenge = await http()
      .post('/admin/auth/2fa/challenge')
      .set('X-Forwarded-For', HOME_IP)
      .set('User-Agent', CHROME_MAC)
      .send({ pendingToken: pending.body.pendingToken, code: verify.body.recoveryCodes[0] })
      .expect(200);
    const used = await notices(admin.id, 'account.recovery_code_used');
    expect(used).toHaveLength(1);
    expect(used[0]!.body).toContain('Te quedan 9 códigos');

    await http()
      .post('/admin/auth/change-password')
      .set(bearer(challenge.body.accessToken))
      .send({ currentPassword: admin.password, newPassword: 'Otra-contraseña-larga-1' })
      .expect(204);
    expect(await notices(admin.id, 'account.password_changed')).toHaveLength(1);
    await waitForEmail(admin.email, { subjectIncludes: 'contraseña' });
  });

  it('las acciones delicadas de otra persona avisan solo a quien lo ha encendido', async () => {
    const owner = await seedSuperAdmin('notice-owner');
    const actor = await seedSuperAdmin('notice-actor');
    const target = await seedSuperAdmin('notice-target');
    const support = await seedSuperAdmin('notice-support');
    await db.superAdmin.update({ where: { id: support.id }, data: { role: 'support' } });
    const ownerToken = await tokenOf(owner);
    const actorToken = await tokenOf(actor);
    const setRole = (role: string) =>
      http()
        .patch(`/admin/super-admins/${target.id}/role`)
        .set(bearer(actorToken))
        .send({ role, actorPassword: actor.password })
        .expect(200);

    // Apagado de serie: solo se entera quien ha sufrido el cambio.
    await setRole('support');
    expect(await notices(owner.id, 'team.delicate_action')).toEqual([]);
    expect(await notices(target.id, 'account.access_changed')).toHaveLength(1);

    await http()
      .put('/admin/auth/account-notices')
      .set(bearer(await tokenOf(support)))
      .send({ delicateActions: true })
      .expect(403);
    await http()
      .put('/admin/auth/account-notices')
      .set(bearer(ownerToken))
      .send({ delicateActions: true })
      .expect(200);
    const prefs = await http().get('/admin/auth/account-notices').set(bearer(ownerToken));
    expect(prefs.body).toEqual({ delicateActions: true });

    // Aunque tenga encendidas las acciones delicadas, a quien sufre el cambio
    // le llega un solo aviso: el de su cuenta.
    await db.superAdmin.update({
      where: { id: target.id },
      data: { delicateActionNotices: true },
    });
    await setRole('superadmin');
    expect(await notices(target.id, 'account.access_changed')).toHaveLength(2);
    expect(await notices(target.id, 'team.delicate_action')).toEqual([]);
    await db.superAdmin.update({
      where: { id: target.id },
      data: { delicateActionNotices: false },
    });
    const told = await notices(owner.id, 'team.delicate_action');
    expect(told).toHaveLength(1);
    expect(told[0]!.title).toBe('Test notice-actor: Rol de super admin cambiado');
    expect(told[0]!.body).toContain('Test notice-target');
    // Dar acceso total avisa a todos los superadmins, también a quien lo hace.
    expect(await notices(actor.id, 'team.delicate_action')).toHaveLength(1);

    // El registro dice qué rol tenía antes y sobre quién.
    const log = await lastLog('admin.super_admin.role_changed', actor.id);
    expect(log.changes).toMatchObject({ role: 'superadmin', previousRole: 'support' });

    // Una descarga repetida no avisa dos veces.
    for (let i = 0; i < 2; i += 1) {
      await http().get('/admin/audit-logs?export=true').set(bearer(actorToken)).expect(200);
    }
    expect(await notices(owner.id, 'team.delicate_action')).toHaveLength(2);

    await db.superAdmin.update({
      where: { id: owner.id },
      data: { delicateActionNotices: false },
    });
  });

  it('los ajustes guardan el antes y el después, y un bloqueo dice sobre quién', async () => {
    const admin = await seedSuperAdmin('notice-diff');
    const token = await tokenOf(admin);
    const month = '2031-03';
    const setSpend = (amount: number) =>
      http()
        .put(`/admin/finance/marketing-spend/${month}`)
        .set(bearer(token))
        .send({ amount })
        .expect(200);
    await setSpend(100);
    await setSpend(250);
    const spend = await lastLog('admin.marketing_spend.updated', admin.id);
    expect(spend.changes).toMatchObject({ changed: { amount: { before: 100, after: 250 } } });
    await db.platformMarketingSpend.deleteMany({ where: { month } });

    const email = `notice-block-${Date.now().toString(36)}@example.com`;
    await http()
      .post('/admin/security-blocks')
      .set(bearer(token))
      .send({ kind: 'email', value: email, reason: 'prueba' })
      .expect(204);
    const list = await http()
      .get('/admin/audit-logs')
      .set(bearer(token))
      .query({ action: 'admin.security_block.created', superAdminId: admin.id })
      .expect(200);
    expect(list.body.items[0].targetName).toBe(email);
    await db.securityBlock.deleteMany({ where: { value: email } });
  });
});
