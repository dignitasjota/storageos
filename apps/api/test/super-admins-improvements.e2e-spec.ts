import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { rescueSuperAdmin } from '../src/scripts/rescue-superadmin';

import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin, type SeededSuperAdmin } from './helpers/super-admin';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const STAMP = Date.now().toString(36);
/** Con el prefijo que borra `cleanupSuperAdmins`. */
const emailFor = (name: string) => `test-2fa-imp-${name}-${STAMP}@storageos.local`;

interface Signed {
  admin: SeededSuperAdmin;
  auth: { Authorization: string };
}

describe('Super admins: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let boss: Signed;
  /** La propietaria que hubiera antes de la prueba, para devolverla. */
  let previousOwnerId: string | null = null;

  const http = () => request(app.getHttpServer());
  const login = (email: string, password: string) =>
    http().post('/admin/auth/login').send({ email, password });
  const account = (id: string) => db.superAdmin.findUniqueOrThrow({ where: { id } });

  async function signedIn(prefix: string, role: 'superadmin' | 'support' = 'superadmin') {
    const admin = await seedSuperAdmin(prefix);
    if (role !== 'superadmin') {
      await db.superAdmin.update({ where: { id: admin.id }, data: { role } });
    }
    const res = await login(admin.email, admin.password).expect(200);
    return { admin, auth: { Authorization: `Bearer ${res.body.accessToken}` } } as Signed;
  }

  const confirmToken = async (email: string) =>
    extractToken(
      (await waitForEmail(email, { subjectIncludes: 'Confirma tu email' })).Text,
      '/admin/confirm-email',
    );
  const confirmEmail = (token: string) =>
    http().post('/admin/auth/email-change/confirm').send({ token });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    const owner = await db.superAdmin.findFirst({ where: { isOwner: true } });
    previousOwnerId = owner?.id ?? null;
    await db.superAdmin.updateMany({ where: { isOwner: true }, data: { isOwner: false } });
    app = await createTestApp();
    boss = await signedIn('imp-boss');
  });

  afterAll(async () => {
    await app.close();
    await cleanupSuperAdmins();
    if (previousOwnerId) {
      await db.superAdmin.updateMany({
        where: { id: previousOwnerId },
        data: { isOwner: true },
      });
    }
    await db.$disconnect();
  });

  it('crear, ascender a superadmin y reactivar piden la contraseña propia', async () => {
    const email = emailFor('pwd');
    const body = { email, fullName: 'Con Contraseña', role: 'support' };
    const none = await http().post('/admin/super-admins').set(boss.auth).send(body).expect(403);
    expect(none.body.code).toBe('password_required');
    const wrong = await http()
      .post('/admin/super-admins')
      .set(boss.auth)
      .send({ ...body, actorPassword: 'no-es-la-mia' })
      .expect(403);
    expect(wrong.body.code).toBe('wrong_password');
    expect(await db.superAdmin.count({ where: { email } })).toBe(0);

    const rep = await http()
      .post('/admin/sales-team/reps')
      .set(boss.auth)
      .send({ email: emailFor('rep'), fullName: 'Comercial Nuevo' })
      .expect(403);
    expect(rep.body.code).toBe('password_required');

    const target = await seedSuperAdmin('imp-pwd-target');
    const role = `/admin/super-admins/${target.id}/role`;
    // Bajar de rol no la pide; subir a superadmin, sí.
    await http().patch(role).set(boss.auth).send({ role: 'support' }).expect(200);
    const up = await http().patch(role).set(boss.auth).send({ role: 'superadmin' }).expect(403);
    expect(up.body.code).toBe('password_required');
    expect((await account(target.id)).role).toBe('support');
    await http()
      .patch(role)
      .set(boss.auth)
      .send({ role: 'superadmin', actorPassword: boss.admin.password })
      .expect(200);

    const active = `/admin/super-admins/${target.id}/active`;
    await http().patch(active).set(boss.auth).send({ isActive: false }).expect(200);
    const back = await http().patch(active).set(boss.auth).send({ isActive: true }).expect(403);
    expect(back.body.code).toBe('password_required');
    expect((await account(target.id)).isActive).toBe(false);
    await http()
      .patch(active)
      .set(boss.auth)
      .send({ isActive: true, actorPassword: boss.admin.password })
      .expect(200);
  });

  it('la cuenta propietaria: nadie más la toca, y el comando del servidor sí', async () => {
    const owner = await signedIn('imp-owner');
    const other = await signedIn('imp-other');
    const support = await signedIn('imp-owner-support', 'support');
    const claim = (who: Signed, id: string) =>
      http()
        .put(`/admin/super-admins/${id}/owner`)
        .set(who.auth)
        .send({ password: who.admin.password });

    // Sin propietaria, cada uno solo puede marcar la suya.
    expect((await claim(other, owner.admin.id)).body.code).toBe('owner_claim_self');
    await claim(support, support.admin.id).expect(403);
    const mine = await claim(owner, owner.admin.id).expect(200);
    expect(mine.body.isOwner).toBe(true);

    await db.superAdmin.update({
      where: { id: owner.admin.id },
      data: { twoFactorEnabled: true, twoFactorSecretEncrypted: 'x' },
    });
    const url = `/admin/super-admins/${owner.admin.id}`;
    const password = other.admin.password;
    const attempts = [
      http().patch(`${url}/active`).set(other.auth).send({ isActive: false }),
      http().patch(`${url}/role`).set(other.auth).send({ role: 'support' }),
      http()
        .patch(url)
        .set(other.auth)
        .send({ email: emailFor('stolen'), actorPassword: password }),
      http().post(`${url}/reset-two-factor`).set(other.auth).send({ password }),
      http().delete(url).set(other.auth),
      claim(other, other.admin.id),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect([res.status, res.body.code]).toEqual([403, 'owner_protected']);
    }
    expect(await account(owner.admin.id)).toMatchObject({
      isActive: true,
      role: 'superadmin',
      email: owner.admin.email,
      pendingEmail: null,
      twoFactorEnabled: true,
      isOwner: true,
    });
    // El nombre sí se puede corregir.
    await http().patch(url).set(other.auth).send({ fullName: 'La Dueña' }).expect(200);

    // Solo ella la pasa, y solo a un superadmin.
    expect((await claim(owner, support.admin.id)).body.code).toBe('owner_must_be_superadmin');
    await claim(owner, other.admin.id).expect(200);
    expect((await account(owner.admin.id)).isOwner).toBe(false);
    expect((await account(other.admin.id)).isOwner).toBe(true);

    // El rescate del servidor puede con ella y la mueve.
    await rescueSuperAdmin(db, {
      email: other.admin.email,
      removeOwner: true,
      webBaseUrl: 'http://localhost:3000',
    });
    expect((await account(other.admin.id)).isOwner).toBe(false);
    await rescueSuperAdmin(db, {
      email: owner.admin.email,
      setOwner: true,
      resetTwoFactor: true,
      webBaseUrl: 'http://localhost:3000',
    });
    expect(await account(owner.admin.id)).toMatchObject({
      isOwner: true,
      twoFactorEnabled: false,
    });
    await expect(
      rescueSuperAdmin(db, {
        email: support.admin.email,
        setOwner: true,
        webBaseUrl: 'http://localhost:3000',
      }),
    ).rejects.toThrow('superadmin activo');
    await db.superAdmin.update({ where: { id: owner.admin.id }, data: { isOwner: false } });
  });

  it('el email nuevo no vale hasta confirmarlo desde esa dirección, y una sola vez', async () => {
    const target = await seedSuperAdmin('imp-mail');
    const email = emailFor('confirmed');
    const url = `/admin/super-admins/${target.id}`;
    const none = await http().patch(url).set(boss.auth).send({ email }).expect(403);
    expect(none.body.code).toBe('password_required');

    const asked = await http()
      .patch(url)
      .set(boss.auth)
      .send({ email, actorPassword: boss.admin.password })
      .expect(200);
    expect(asked.body).toMatchObject({ email: target.email, pendingEmail: email, emailSent: true });
    // Mientras tanto, entra con el de siempre y no con el nuevo.
    await login(target.email, target.password).expect(200);
    await login(email, target.password).expect(401);

    const token = await confirmToken(email);
    await confirmEmail(`${target.id}.${'x'.repeat(43)}`).expect(400);
    await confirmEmail(token).expect(204);
    expect((await confirmEmail(token)).body.code).toBe('invalid_token');
    await login(email, target.password).expect(200);
    await login(target.email, target.password).expect(401);
    expect(
      await db.superAdminAuditLog.count({
        where: { targetId: target.id, action: 'admin.super_admin.email_changed' },
      }),
    ).toBe(1);
  });

  it('un cambio de email caducado, anulado o de una cuenta desactivada no se aplica', async () => {
    const target = await seedSuperAdmin('imp-mail-off');
    const url = `/admin/super-admins/${target.id}`;
    const ask = async (name: string) => {
      await http()
        .patch(url)
        .set(boss.auth)
        .send({ email: emailFor(name), actorPassword: boss.admin.password })
        .expect(200);
      return confirmToken(emailFor(name));
    };

    const expired = await ask('expired');
    await db.superAdmin.update({
      where: { id: target.id },
      data: { emailChangeExpiresAt: new Date(Date.now() - 1000) },
    });
    await confirmEmail(expired).expect(400);

    const cancelled = await ask('cancelled');
    await http().delete(`${url}/email-change`).set(boss.auth).expect(204);
    await confirmEmail(cancelled).expect(400);

    const off = await ask('deactivated');
    await http().patch(`${url}/active`).set(boss.auth).send({ isActive: false }).expect(200);
    await confirmEmail(off).expect(400);
    expect((await account(target.id)).email).toBe(target.email);
  });

  it('cada cuenta cambia su propio email con su contraseña', async () => {
    const self = await signedIn('imp-self');
    const email = emailFor('self');
    await http()
      .patch(`/admin/super-admins/${self.admin.id}`)
      .set(self.auth)
      .send({ email, actorPassword: self.admin.password })
      .expect(200);
    await confirmEmail(await confirmToken(email)).expect(204);
    await login(email, self.admin.password).expect(200);
  });

  it('la ficha: actividad, sesiones, verificación en dos pasos y últimas acciones', async () => {
    const target = await signedIn('imp-card');
    const created = await http()
      .post('/admin/super-admins')
      .set(target.auth)
      .send({
        email: emailFor('card-made'),
        fullName: 'Hecha desde la ficha',
        actorPassword: target.admin.password,
      })
      .expect(201);
    expect(created.body.id).toBeTruthy();

    const url = `/admin/super-admins/${target.admin.id}`;
    const res = await http().get(url).set(boss.auth).expect(200);
    expect(res.body.account).toMatchObject({ id: target.admin.id, isOwner: false });
    expect(res.body.sessions).toHaveLength(1);
    expect(res.body.twoFactor).toMatchObject({ enabled: false, recoveryCodesLeft: 0 });
    expect(res.body.activity.activeDaysLast30).toBe(1);
    expect(res.body.activity.actionsLast30Days).toBeGreaterThanOrEqual(2);
    expect(res.body.activity.lastActiveAt).toBeTruthy();
    expect(res.body.recentActions.map((a: { action: string }) => a.action)).toEqual(
      expect.arrayContaining(['admin.login.success', 'admin.super_admin.created']),
    );
    // Ni la contraseña ni los secretos salen.
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|argon2|TokenHash/);

    const support = await signedIn('imp-card-support', 'support');
    await http().get(url).set(support.auth).expect(403);
  });

  it('la migración marca la propietaria solo si hay un único superadmin activo', async () => {
    const sql = readFileSync(
      join(
        __dirname,
        '../../../packages/database/prisma/migrations/20270526100000_super_admin_owner_email_change/migration.sql',
      ),
      'utf8',
    );
    const update = sql.slice(sql.indexOf('UPDATE "super_admins"')).replace(/;\s*$/, '');
    const only = await seedSuperAdmin('imp-only');
    const second = await seedSuperAdmin('imp-second');
    const rollback = new Error('rollback');
    const owners: string[][] = [];
    await expect(
      db.$transaction(async (tx) => {
        await tx.superAdmin.updateMany({
          where: { id: { notIn: [only.id, second.id] } },
          data: { isActive: false },
        });
        for (const secondActive of [true, false]) {
          await tx.superAdmin.update({
            where: { id: second.id },
            data: { isActive: secondActive },
          });
          await tx.$executeRawUnsafe(update);
          const rows = await tx.superAdmin.findMany({ where: { isOwner: true } });
          owners.push(rows.map((r) => r.id));
        }
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(owners).toEqual([[], [only.id]]);
  });
});
