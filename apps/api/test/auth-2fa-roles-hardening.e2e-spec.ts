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
 * para activar la 2FA y tope de fallos con contador propio.
 */
describe('2FA: endurecimiento (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const password = 'Passw0rd!';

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
});
