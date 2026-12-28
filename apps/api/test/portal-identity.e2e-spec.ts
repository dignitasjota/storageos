import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { deleteAllMessages, waitForEmail } from './helpers/mailpit';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** AUTH-002: una sesión del área de clientes no basta para cambiar cómo se entra en ella. */
describe('Portal — comprobaciones de identidad (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const claims = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as {
      exp: number;
      auth_time?: number;
    };

  async function setup(prefix: string) {
    const owner = await registerVerifiedUser(app, prefix);
    const email = `${prefix}-${Date.now()}@e2e.local`;
    const customerId = await createCustomer(app, owner.accessToken, { email });
    return { owner, email, customerId };
  }

  async function linkToken(staffToken: string, customerId: string, path = ''): Promise<string> {
    const gen = await http()
      .post(`/customers/${customerId}/portal-link${path}`)
      .set(bearer(staffToken))
      .expect(201);
    return gen.body.url.match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/)![1] as string;
  }

  async function session(staffToken: string, customerId: string, installedApp = false) {
    const res = await http()
      .post('/portal/login/consume')
      .send({ token: await linkToken(staffToken, customerId), installedApp })
      .expect(200);
    return res.body.accessToken as string;
  }

  async function code(token: string, email: string, purpose: 'password' | 'email') {
    await deleteAllMessages();
    await http().post('/portal/me/security-code').set(bearer(token)).send({ purpose }).expect(204);
    const mail = await waitForEmail(email, { subjectIncludes: 'código' });
    return mail.Text.match(/\b(\d{6})\b/)![1] as string;
  }

  it('la primera contraseña pide un código enviado al email de la ficha y avisa', async () => {
    const { owner, email, customerId } = await setup('pid-first');
    const token = await session(owner.accessToken, customerId);

    const noProof = await http()
      .post('/portal/me/password')
      .set(bearer(token))
      .send({ password: 'ClaveDeAna77' });
    expect(noProof.status).toBe(400);
    expect(noProof.body.code).toBe('identity_code_required');

    const valid = await code(token, email, 'password');
    const wrong = await http()
      .post('/portal/me/password')
      .set(bearer(token))
      .send({ password: 'ClaveDeAna77', code: valid === '000000' ? '111111' : '000000' });
    expect(wrong.body.code).toBe('identity_code_invalid');

    await deleteAllMessages();
    await http()
      .post('/portal/me/password')
      .set(bearer(token))
      .send({ password: 'ClaveDeAna77', code: valid })
      .expect(200);
    const notice = await waitForEmail(email, { subjectIncludes: 'Contraseña guardada' });
    expect(notice.Text).toContain('área de clientes');
  });

  it('cambiar el email pide la contraseña actual o un código al email actual', async () => {
    const { owner, email, customerId } = await setup('pid-email');
    let token = await session(owner.accessToken, customerId);
    const next = `nuevo-${Date.now()}@e2e.local`;

    const noProof = await http()
      .post('/portal/me/email-change')
      .set(bearer(token))
      .send({ email: next });
    expect(noProof.status).toBe(400);
    expect(noProof.body.code).toBe('identity_code_required');

    // Un código pedido para la contraseña no sirve para el email.
    const other = await code(token, email, 'password');
    const crossed = await http()
      .post('/portal/me/email-change')
      .set(bearer(token))
      .send({ email: next, code: other });
    expect(crossed.body.code).toBe('identity_code_invalid');

    const valid = await code(token, email, 'email');
    await http()
      .post('/portal/me/email-change')
      .set(bearer(token))
      .send({ email: next, code: valid })
      .expect(204);

    // Con contraseña puesta, vale la actual.
    const withPwd = await http()
      .post('/portal/me/password')
      .set(bearer(token))
      .send({ password: 'ClaveDeAna77', code: await code(token, email, 'password') })
      .expect(200);
    token = withPwd.body.accessToken as string;
    const bad = await http()
      .post('/portal/me/email-change')
      .set(bearer(token))
      .send({ email: next, currentPassword: 'otra-clave' });
    expect(bad.body.code).toBe('current_password_invalid');
    await http()
      .post('/portal/me/email-change')
      .set(bearer(token))
      .send({ email: next, currentPassword: 'ClaveDeAna77' })
      .expect(204);
  });

  it('«Cerrar sesiones» quita la contraseña y los enlaces pendientes, salvo que se pida conservarla', async () => {
    const { owner, email, customerId } = await setup('pid-revoke');
    const staff = bearer(owner.accessToken);
    const login = () =>
      http()
        .post('/portal/login/password')
        .send({ tenantSlug: owner.slug, email, password: 'ClaveDeAna77' });
    const setPassword = async () => {
      const token = await session(owner.accessToken, customerId);
      await http()
        .post('/portal/me/password')
        .set(bearer(token))
        .send({ password: 'ClaveDeAna77', code: await code(token, email, 'password') })
        .expect(200);
    };

    await setPassword();
    await http()
      .post(`/customers/${customerId}/portal-link/revoke-sessions`)
      .set(staff)
      .send({ removePassword: false })
      .expect(204);
    await login().expect(200);

    const pending = await linkToken(owner.accessToken, customerId);
    await http()
      .post(`/customers/${customerId}/portal-link/revoke-sessions`)
      .set(staff)
      .expect(204);
    await login().expect(401);
    await http().post('/portal/login/consume').send({ token: pending }).expect(401);
  });

  it('la renovación no pasa de 90 días desde la última identificación', async () => {
    const { owner, customerId } = await setup('pid-cap');
    const token = await session(owner.accessToken, customerId, true);
    const first = claims(token);
    expect(first.auth_time).toBeGreaterThan(0);

    const renew = (bearerToken: string) =>
      http().post('/portal/me/session/renew').set(bearer(bearerToken)).send({ installedApp: true });
    const renewed = await renew(token).expect(200);
    expect(claims(renewed.body.accessToken).auth_time).toBe(first.auth_time);

    const day = 24 * 60 * 60;
    const real = Date.now;
    let current = token;
    try {
      // La app se abre cada 25 días: a los 75 la sesión nueva ya solo llega a 90.
      for (const days of [25, 50, 75]) {
        jest.spyOn(Date, 'now').mockImplementation(() => real() + days * day * 1000);
        const res = await renew(current).expect(200);
        current = res.body.accessToken as string;
      }
      expect(claims(current).exp).toBeLessThanOrEqual(first.auth_time! + 90 * day);
      jest.spyOn(Date, 'now').mockImplementation(() => real() + 91 * day * 1000);
      await renew(current).expect(401);
    } finally {
      jest.restoreAllMocks();
    }
  });

  /** AUTH-017: copiar el enlace es entrar como el inquilino. */
  it('solo propietario y gestor copian el enlace; abrirlo avisa al inquilino', async () => {
    const { owner, email, customerId } = await setup('pid-staff');
    const employee = await scopedUser(app, owner, { role: 'staff', facilityIds: [] });
    const manager = await scopedUser(app, owner, { role: 'manager', facilityIds: [] });

    for (const path of ['', '/password-reset-link']) {
      await http().post(`/customers/${customerId}/portal-link${path}`).set(employee).expect(403);
    }
    await http().post(`/customers/${customerId}/portal-link/send-email`).set(employee).expect(200);

    const copied = await linkToken(manager.Authorization.slice(7), customerId);
    await deleteAllMessages();
    await http().post('/portal/login/consume').send({ token: copied }).expect(200);
    const notice = await waitForEmail(email, { subjectIncludes: 'Se ha abierto' });
    expect(notice.Text).toContain('generó');
  });
});
