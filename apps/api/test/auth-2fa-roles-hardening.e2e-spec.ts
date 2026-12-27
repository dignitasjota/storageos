import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AuditService } from '../src/modules/auth/audit.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages, extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants, uniqueTestIds } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';
import { generateTotpCode } from './helpers/totp';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * 2FA obligatoria al aceptar una invitación o activar la cuenta, contraseña
 * para activar la 2FA, tope de fallos con contador propio, destino al borrar
 * un rol a medida y límite de «Gestionar usuarios».
 */
describe('2FA y roles: endurecimiento (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const password = 'Passw0rd!';

  async function createRole(token: string, name: string, permissions: string[]): Promise<string> {
    const res = await http()
      .post('/settings/roles')
      .set(auth(token))
      .send({ name, permissions, baseRole: 'staff' })
      .expect(201);
    return res.body.id as string;
  }

  async function invite(token: string, body: Record<string, unknown>) {
    const email = `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@e2e.local`;
    await http()
      .post('/invitations')
      .set(auth(token))
      .send({ email, ...body })
      .expect(201);
    const mail = await waitForEmail(email, { subjectIncludes: 'invitado' });
    return { email, inviteToken: extractToken(mail.Text, '/invite') };
  }

  function accept(inviteToken: string) {
    return http()
      .post(`/invitations/token/${inviteToken}/accept`)
      .send({ fullName: 'Persona', password });
  }

  async function member(token: string, body: Record<string, unknown>) {
    const { email, inviteToken } = await invite(token, body);
    const res = await accept(inviteToken).expect(200);
    return { email, id: res.body.user.id as string, token: res.body.accessToken as string };
  }

  /** Alta sin activar: devuelve el enlace de verificación. */
  async function pendingAccount(prefix: string) {
    const ids = uniqueTestIds(prefix);
    await http()
      .post('/auth/register')
      .redirects(1)
      .send({
        tenantName: `Test ${prefix}`,
        tenantSlug: ids.slug,
        fullName: 'Test User',
        email: ids.email,
        password,
        acceptTerms: true,
      })
      .expect(201);
    const mail = await waitForEmail(ids.email, { subjectIncludes: 'Verifica' });
    return { ...ids, token: extractToken(mail.Text, '/verify-email') };
  }

  const cookiesOf = (res: request.Response): string[] => {
    const raw = res.headers['set-cookie'] as unknown as string[] | string | undefined;
    return raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  };

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('aceptar una invitación con 2FA exigida no da sesión hasta activarla', async () => {
    const owner = await registerVerifiedUser(app, 'hard-inv');
    await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorScope: 'all' })
      .expect(200);
    const { inviteToken } = await invite(owner.accessToken, { role: 'staff' });

    const res = await accept(inviteToken).expect(200);
    expect(res.body.requires2faEnrolment).toBe(true);
    expect(res.body.accessToken).toBeUndefined();
    expect(cookiesOf(res).some((c) => c.startsWith('refresh_token='))).toBe(false);

    // Tiene salida: activa la verificación y entra.
    const setup = await http()
      .post('/auth/2fa/enrol-required/setup')
      .send({ enrolmentToken: res.body.enrolmentToken })
      .expect(200);
    const done = await http()
      .post('/auth/2fa/enrol-required/verify')
      .send({
        enrolmentToken: res.body.enrolmentToken,
        code: generateTotpCode(setup.body.secretBase32 as string),
      })
      .expect(200);
    expect(typeof done.body.accessToken).toBe('string');
  });

  it('activar la cuenta respeta la 2FA exigida y la ya activada', async () => {
    const required = await pendingAccount('hard-ver');
    await admin.tenant.update({
      where: { slug: required.slug },
      data: { twoFactorScope: 'all' },
    });
    const res = await http().post('/auth/verify-email').send({ token: required.token }).expect(200);
    expect(res.body.requires2faEnrolment).toBe(true);
    expect(res.body.accessToken).toBeUndefined();
    expect(cookiesOf(res).some((c) => c.startsWith('refresh_token='))).toBe(false);

    // Con la 2FA ya puesta (p. ej. soporte le cambió el email): segundo paso.
    const enabled = await pendingAccount('hard-ver2');
    await admin.user.updateMany({
      where: { email: enabled.email },
      data: { twoFactorEnabled: true },
    });
    const second = await http()
      .post('/auth/verify-email')
      .send({ token: enabled.token })
      .expect(200);
    expect(second.body.requires2fa).toBe(true);
    expect(second.body.accessToken).toBeUndefined();
  });

  it('activar la 2FA pide la contraseña y avisa por correo', async () => {
    const owner = await registerVerifiedUser(app, 'hard-pwd');
    await http().post('/auth/2fa/setup').set(auth(owner.accessToken)).expect(400);
    const wrong = await http()
      .post('/auth/2fa/setup')
      .set(auth(owner.accessToken))
      .send({ currentPassword: 'NoEsEsta123' })
      .expect(403);
    expect(wrong.body.code).toBe('wrong_current_password');
    const setup = await http()
      .post('/auth/2fa/setup')
      .set(auth(owner.accessToken))
      .send({ currentPassword: owner.password })
      .expect(201);
    await http()
      .post('/auth/2fa/verify')
      .set(auth(owner.accessToken))
      .send({ code: generateTotpCode(setup.body.secretBase32 as string) })
      .expect(200);
    await waitForEmail(owner.email, { subjectIncludes: 'dos pasos' });
  });

  it('el tope de fallos funciona aunque no se escriba el registro de actividad', async () => {
    const owner = await registerVerifiedUser(app, 'hard-lock');
    await admin.user.update({
      where: { id: owner.userId },
      // Un secreto que no descifra: cualquier código falla.
      data: { twoFactorEnabled: true, twoFactorSecretEncrypted: 'roto' },
    });
    const login = await http()
      .post('/auth/login')
      .send({ tenantSlug: owner.slug, email: owner.email, password: owner.password })
      .expect(200);
    const spy = jest.spyOn(AuditService.prototype, 'write').mockResolvedValue(undefined);
    try {
      const challenge = () =>
        http()
          .post('/auth/2fa/challenge')
          .send({ pendingToken: login.body.pendingToken, code: '000000' });
      for (let i = 0; i < 5; i += 1) await challenge().expect(403);
      const locked = await challenge().expect(429);
      expect(locked.body.code).toBe('too_many_2fa_attempts');
    } finally {
      spy.mockRestore();
    }
  });

  it('borrar un rol en uso pide destino y mueve también las invitaciones', async () => {
    const owner = await registerVerifiedUser(app, 'hard-role');
    const limited = await createRole(owner.accessToken, 'Limitado', ['units:read']);
    const person = await member(owner.accessToken, { role: 'manager', tenantRoleId: limited });
    const pending = await invite(owner.accessToken, { role: 'manager', tenantRoleId: limited });

    const list = await http().get('/settings/roles').set(auth(owner.accessToken)).expect(200);
    expect(list.body[0]).toMatchObject({ userCount: 1, invitationCount: 1 });

    const refused = await http()
      .delete(`/settings/roles/${limited}`)
      .set(auth(owner.accessToken))
      .expect(409);
    expect(refused.body.code).toBe('role_in_use');
    await http()
      .delete(`/settings/roles/${limited}?moveTo=${limited}`)
      .set(auth(owner.accessToken))
      .expect(400);

    await http()
      .delete(`/settings/roles/${limited}?moveTo=readonly`)
      .set(auth(owner.accessToken))
      .expect(204);
    const user = await admin.user.findUniqueOrThrow({ where: { id: person.id } });
    expect(user).toMatchObject({ role: 'readonly', tenantRoleId: null });
    const res = await accept(pending.inviteToken).expect(200);
    expect(res.body.user.role).toBe('readonly');

    // A otro rol a medida.
    const from = await createRole(owner.accessToken, 'Origen', ['units:read']);
    const to = await createRole(owner.accessToken, 'Destino', ['units:read']);
    await http()
      .patch(`/settings/users/${person.id}/tenant-role`)
      .set(auth(owner.accessToken))
      .send({ tenantRoleId: from })
      .expect(204);
    await http()
      .delete(`/settings/roles/${from}?moveTo=${to}`)
      .set(auth(owner.accessToken))
      .expect(204);
    const moved = await admin.user.findUniqueOrThrow({ where: { id: person.id } });
    expect(moved.tenantRoleId).toBe(to);

    // Un rol que nadie usa se borra sin destino.
    const unused = await createRole(owner.accessToken, 'Sin uso', []);
    await http().delete(`/settings/roles/${unused}`).set(auth(owner.accessToken)).expect(204);
  });

  it('«Gestionar usuarios» no alcanza a quien tiene más permisos; el propietario sí', async () => {
    const owner = await registerVerifiedUser(app, 'hard-users');
    const manager = await member(owner.accessToken, { role: 'manager' });
    const hr = await createRole(owner.accessToken, 'Personal', [
      'users:read',
      'users:manage',
      'units:read',
    ]);
    const small = await createRole(owner.accessToken, 'Consulta', ['units:read']);
    const boss = await member(owner.accessToken, { role: 'staff', tenantRoleId: hr });
    const junior = await member(owner.accessToken, { role: 'staff', tenantRoleId: small });

    const downgrade = await http()
      .patch(`/users/${manager.id}`)
      .set(auth(boss.token))
      .send({ role: 'readonly' })
      .expect(403);
    expect(downgrade.body.code).toBe('target_has_more_permissions');
    await http().delete(`/users/${manager.id}`).set(auth(boss.token)).expect(403);
    await http()
      .patch(`/users/${boss.id}`)
      .set(auth(boss.token))
      .send({ role: 'readonly' })
      .expect(400);

    // Sobre sí (datos) y sobre quien puede menos, sigue pudiendo.
    await http()
      .patch(`/users/${boss.id}`)
      .set(auth(boss.token))
      .send({ fullName: 'Jefa de personal' })
      .expect(200);
    await http().delete(`/users/${junior.id}`).set(auth(boss.token)).expect(204);
    await http().delete(`/users/${manager.id}`).set(auth(owner.accessToken)).expect(204);
  });
});
