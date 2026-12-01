import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';
import { generateTotpCode } from './helpers/totp';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * Regla de la verificación en dos pasos ampliada: a nadie, a propietarios y
 * gestores, a todo el equipo y, además, a roles a medida concretos.
 */
describe('Regla de 2FA por roles (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function login(user: { slug: string; email: string; password: string }) {
    return http()
      .post('/auth/login')
      .send({ tenantSlug: user.slug, email: user.email, password: user.password });
  }

  async function createRole(token: string, name: string, permissions: string[] = []) {
    const res = await http()
      .post('/settings/roles')
      .set(auth(token))
      .send({ name, permissions, baseRole: 'staff' })
      .expect(201);
    return res.body.id as string;
  }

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

  it('«todo el equipo»: a un empleado sin 2FA se le pide activarla al entrar y al renovar', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-all');
    const patch = await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorScope: 'all' })
      .expect(200);
    expect(patch.body).toMatchObject({
      twoFactorScope: 'all',
      twoFactorRoleIds: [],
      requireTwoFactorForManagers: true,
    });

    // La persona pasa a empleado (staff): con la regla de antes no le afectaba.
    await admin.user.update({ where: { id: owner.userId }, data: { role: 'staff' } });

    const res = await login(owner);
    expect(res.status).toBe(200);
    expect(res.body.requires2faEnrolment).toBe(true);
    expect(res.body.accessToken).toBeUndefined();

    const refresh = await http().post('/auth/refresh').set('Cookie', owner.refreshCookie);
    expect(refresh.status).toBe(403);
    expect(refresh.body.code).toBe('two_factor_enrolment_required');

    // Y con la verificación activada no puede quitársela.
    const setup = await http()
      .post('/auth/2fa/enrol-required/setup')
      .send({ enrolmentToken: res.body.enrolmentToken })
      .expect(200);
    const verify = await http()
      .post('/auth/2fa/enrol-required/verify')
      .send({
        enrolmentToken: res.body.enrolmentToken,
        code: generateTotpCode(setup.body.secretBase32 as string),
      })
      .expect(200);
    const disable = await http()
      .post('/auth/2fa/disable')
      .set(auth(verify.body.accessToken as string))
      .send({
        currentPassword: owner.password,
        code: generateTotpCode(setup.body.secretBase32 as string),
      });
    expect(disable.status).toBe(400);
    expect(disable.body.code).toBe('two_factor_required_by_policy');
  });

  it('rol a medida elegido: se le exige; rol no elegido: entra sin ella', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-role');
    const cobros = await createRole(owner.accessToken, 'Cobros');
    const limpieza = await createRole(owner.accessToken, 'Limpieza');

    const patch = await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorScope: 'none', twoFactorRoleIds: [cobros, cobros] })
      .expect(200);
    expect(patch.body.twoFactorScope).toBe('none');
    expect(patch.body.twoFactorRoleIds).toEqual([cobros]);
    expect(patch.body.twoFactorRoles).toEqual([{ id: cobros, name: 'Cobros' }]);
    expect(patch.body.requireTwoFactorForManagers).toBe(false);

    // El propietario no está en la regla: entra con normalidad.
    const ownerLogin = await login(owner);
    expect(typeof ownerLogin.body.accessToken).toBe('string');

    // Con el rol «Limpieza» (no elegido) entra sin 2FA.
    await admin.user.update({
      where: { id: owner.userId },
      data: { role: 'staff', tenantRoleId: limpieza },
    });
    const notChosen = await login(owner);
    expect(notChosen.status).toBe(200);
    expect(typeof notChosen.body.accessToken).toBe('string');
    expect(notChosen.body.requires2faEnrolment).toBeUndefined();

    // Con el rol «Cobros» (elegido) se le exige.
    await admin.user.update({ where: { id: owner.userId }, data: { tenantRoleId: cobros } });
    const chosen = await login(owner);
    expect(chosen.status).toBe(200);
    expect(chosen.body.requires2faEnrolment).toBe(true);
    expect(chosen.body.accessToken).toBeUndefined();
    const refresh = await http().post('/auth/refresh').set('Cookie', owner.refreshCookie);
    expect(refresh.status).toBe(403);
    expect(refresh.body.code).toBe('two_factor_enrolment_required');
  });

  it('«propietarios y gestores» incluye un rol a medida con base de gestor sin marcarlo', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-base');
    const encargado = await http()
      .post('/settings/roles')
      .set(auth(owner.accessToken))
      .send({ name: 'Encargado', permissions: [], baseRole: 'manager' })
      .expect(201);
    await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorScope: 'managers', twoFactorRoleIds: [] })
      .expect(200);

    // Empleado (staff) con el rol a medida «Encargado» (base gestor): se le exige.
    await admin.user.update({
      where: { id: owner.userId },
      data: { role: 'staff', tenantRoleId: encargado.body.id as string },
    });
    const res = await login(owner);
    expect(res.status).toBe(200);
    expect(res.body.requires2faEnrolment).toBe(true);
    const refresh = await http().post('/auth/refresh').set('Cookie', owner.refreshCookie);
    expect(refresh.status).toBe(403);
    expect(refresh.body.code).toBe('two_factor_enrolment_required');

    // Con la regla en «a nadie», ese mismo rol entra sin ella.
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: { twoFactorScope: 'none', requireTwoFactorForManagers: false },
    });
    const free = await login(owner);
    expect(typeof free.body.accessToken).toBe('string');
    expect(free.body.requires2faEnrolment).toBeUndefined();
  });

  it('el antiguo interruptor sigue valiendo y no toca los roles elegidos', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-legacy');
    const role = await createRole(owner.accessToken, 'Caja');
    await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorRoleIds: [role] })
      .expect(200);

    const on = await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ requireTwoFactorForManagers: true })
      .expect(200);
    expect(on.body).toMatchObject({
      twoFactorScope: 'managers',
      twoFactorRoleIds: [role],
      requireTwoFactorForManagers: true,
    });
    const row = await admin.tenant.findUniqueOrThrow({ where: { id: owner.tenantId } });
    expect(row.requireTwoFactorForManagers).toBe(true);

    const off = await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ requireTwoFactorForManagers: false })
      .expect(200);
    expect(off.body).toMatchObject({ twoFactorScope: 'none', twoFactorRoleIds: [role] });

    // Un rol borrado deja de salir en la regla.
    await http().delete(`/settings/roles/${role}`).set(auth(owner.accessToken)).expect(204);
    const get = await http().get('/settings/tenant/security').set(auth(owner.accessToken));
    expect(get.body.twoFactorRoleIds).toEqual([]);

    // Queda en el registro de actividad.
    const audit = await admin.auditLog.findFirst({
      where: { tenantId: owner.tenantId, action: 'tenant.security.require_2fa_changed' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(audit?.changes).toMatchObject({ scope: { from: 'managers', to: 'none' } });
  });

  it('solo el propietario la cambia y los roles tienen que ser de la empresa', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-owner');
    const bad = await http()
      .patch('/settings/tenant/security')
      .set(auth(owner.accessToken))
      .send({ twoFactorRoleIds: ['00000000-0000-4000-8000-000000000000'] });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('role_not_found');

    // Un rol a medida con `settings:manage` no basta.
    const role = await createRole(owner.accessToken, 'Administración', [
      'settings:read',
      'settings:manage',
    ]);
    await admin.user.update({
      where: { id: owner.userId },
      data: { role: 'staff', tenantRoleId: role },
    });
    const res = await login(owner);
    const forbidden = await http()
      .patch('/settings/tenant/security')
      .set(auth(res.body.accessToken as string))
      .send({ twoFactorScope: 'all' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe('owner_only');
  });

  it('la migración conserva la regla: quien tenía el interruptor pasa a propietarios y gestores', async () => {
    const owner = await registerVerifiedUser(app, 'tfp-migration');
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: { requireTwoFactorForManagers: true, twoFactorScope: 'none' },
    });
    const sql = readFileSync(
      join(
        __dirname,
        '../../../packages/database/prisma/migrations/20270421100000_two_factor_policy/migration.sql',
      ),
      'utf8',
    );
    const update = sql
      .split(';')
      .map((s) => s.replace(/--.*$/gm, '').trim())
      .find((s) => s.startsWith('UPDATE tenants'));
    expect(update).toBeDefined();
    await admin.$executeRawUnsafe(`${update} AND id = '${owner.tenantId}'`);

    const get = await http().get('/settings/tenant/security').set(auth(owner.accessToken));
    expect(get.body).toMatchObject({
      twoFactorScope: 'managers',
      requireTwoFactorForManagers: true,
    });
    const res = await login(owner);
    expect(res.body.requires2faEnrolment).toBe(true);
  });
});
