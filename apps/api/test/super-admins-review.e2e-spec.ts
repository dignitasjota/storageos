import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { SuperAdminService } from '../src/modules/admin/super-admin.service';
import { EmailService } from '../src/modules/email/email.service';
import { rescueSuperAdmin } from '../src/scripts/rescue-superadmin';
import { ensureBootstrapSuperAdmin } from '../src/scripts/superadmin-bootstrap';

import { registerVerifiedUser } from './helpers/auth-flow';
import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin, type SeededSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const STAMP = Date.now().toString(36);
/** Con el prefijo que borra `cleanupSuperAdmins`. */
const emailFor = (name: string) => `test-2fa-${name}-${STAMP}@storageos.local`;
const PASSWORD = 'NuevaClave!12345';

const refreshCookie = (headers: Record<string, unknown>): string => {
  const raw = headers['set-cookie'] as unknown as string[] | undefined;
  return ((raw ?? []).find((c) => c.startsWith('super_admin_refresh=')) ?? '').split(
    ';',
  )[0] as string;
};

describe('Super admins: ciclo de vida de las cuentas (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let boss: { admin: SeededSuperAdmin; auth: { Authorization: string }; cookie: string };
  const leadIds: string[] = [];

  const http = () => request(app.getHttpServer());
  const login = (email: string, password: string) =>
    http().post('/admin/auth/login').send({ email, password });
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function signedIn(prefix: string, role: 'superadmin' | 'support' | 'sales' = 'superadmin') {
    const admin = await seedSuperAdmin(prefix);
    if (role !== 'superadmin') {
      await db.superAdmin.update({
        where: { id: admin.id },
        data: { role, salesTwoFactorExempt: role === 'sales' },
      });
    }
    const res = await login(admin.email, admin.password).expect(200);
    return { admin, auth: bearer(res.body.accessToken), cookie: refreshCookie(res.headers) };
  }

  async function invite(email: string, role = 'support') {
    const res = await http()
      .post('/admin/super-admins')
      .set(boss.auth)
      .send({ email, fullName: 'Persona Invitada', role, actorPassword: boss.admin.password })
      .expect(201);
    return res.body as { id: string; isActive: boolean; invitation: string; emailSent: boolean };
  }

  const linkFor = async (email: string, subjectIncludes: string) =>
    extractToken((await waitForEmail(email, { subjectIncludes })).Text, '/admin/reset-password');

  const accept = (token: string) =>
    http().post('/admin/auth/password/reset').send({ token, newPassword: PASSWORD });

  const notices = (recipientId: string, type: string) =>
    db.superAdminNotification.findMany({ where: { recipientId, type } });

  /** El aviso se crea al vuelo, después de responder. */
  async function eventually<T>(read: () => Promise<T[]>): Promise<T[]> {
    for (let i = 0; i < 50; i += 1) {
      const rows = await read();
      if (rows.length > 0) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return [];
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await cleanupSuperAdmins();
    app = await createTestApp();
    boss = await signedIn('sar-boss');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db.platformLead.deleteMany({ where: { id: { in: leadIds } } });
    await app.close();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await db.$disconnect();
  });

  it('una invitación no está activa hasta aceptarla; caduca, se reenvía y se cancela', async () => {
    const email = emailFor('invite');
    const created = await invite(email);
    expect(created).toMatchObject({ isActive: false, invitation: 'pending', emailSent: true });
    const first = await linkFor(email, 'acceso');

    // «He olvidado mi contraseña» no pisa el enlace de la invitación.
    const before = await db.superAdmin.findUniqueOrThrow({ where: { id: created.id } });
    await app.get(SuperAdminService).requestPasswordReset(email);
    const after = await db.superAdmin.findUniqueOrThrow({ where: { id: created.id } });
    expect(after.passwordResetTokenHash).toBe(before.passwordResetTokenHash);

    // No se «reactiva» a mano.
    const forced = await http()
      .patch(`/admin/super-admins/${created.id}/active`)
      .set(boss.auth)
      .send({ isActive: true, actorPassword: boss.admin.password });
    expect(forced.body.code).toBe('invitation_pending');

    // Caducada: el enlace no vale y se ve como tal.
    await db.superAdmin.update({
      where: { id: created.id },
      data: { passwordResetExpiresAt: new Date(Date.now() - 1000) },
    });
    expect((await accept(first)).body.code).toBe('invalid_token');
    const list = await http().get('/admin/super-admins').set(boss.auth).expect(200);
    expect(list.body.find((a: { id: string }) => a.id === created.id).invitation).toBe('expired');

    // Reenviada: el enlace nuevo la activa.
    await http()
      .post(`/admin/super-admins/${created.id}/resend-invitation`)
      .set(boss.auth)
      .expect(200);
    const second = await linkFor(email, 'acceso');
    expect((await accept(first)).status).toBe(400);
    expect((await accept(second)).status).toBe(204);
    expect((await login(email, PASSWORD)).status).toBe(200);
    expect(
      await db.superAdminAuditLog.count({
        where: { superAdminId: created.id, action: 'admin.super_admin.invitation_accepted' },
      }),
    ).toBe(1);

    // Ya usada, no se borra.
    const used = await http().delete(`/admin/super-admins/${created.id}`).set(boss.auth);
    expect(used.body.code).toBe('account_has_history');

    // Una invitación sin aceptar sí, y la dirección queda libre.
    const typo = await invite(emailFor('typo'));
    await http().delete(`/admin/super-admins/${typo.id}`).set(boss.auth).expect(204);
    await invite(emailFor('typo'));
    const duplicate = await http()
      .post('/admin/super-admins')
      .set(boss.auth)
      .send({
        email: emailFor('typo'),
        fullName: 'Otra vez',
        actorPassword: boss.admin.password,
      });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('super_admin_exists');
  });

  it('si el correo del alta falla, la cuenta consta en el registro y se puede reenviar', async () => {
    const email = emailFor('mailfail');
    const spy = jest
      .spyOn(app.get(EmailService), 'sendRendered')
      .mockRejectedValue(new Error('proveedor caído'));
    const created = await invite(email, 'superadmin');
    expect(created.emailSent).toBe(false);

    const rep = await http()
      .post('/admin/sales-team/reps')
      .set(boss.auth)
      .send({
        email: emailFor('repfail'),
        fullName: 'Comercial Sin Correo',
        actorPassword: boss.admin.password,
      })
      .expect(201);
    expect(rep.body).toMatchObject({ emailSent: false, invitation: 'pending' });
    expect(rep.body.salesCode).toBeTruthy();
    expect(rep.body.plan).toBeTruthy();
    spy.mockRestore();

    expect(
      await db.superAdminAuditLog.count({
        where: { targetId: created.id, action: 'admin.super_admin.created' },
      }),
    ).toBe(1);
    const resent = await http()
      .post(`/admin/super-admins/${created.id}/resend-invitation`)
      .set(boss.auth)
      .expect(200);
    expect(resent.body.emailSent).toBe(true);
    await http().delete(`/admin/super-admins/${rep.body.id}`).set(boss.auth).expect(204);
  });

  it('dos superadmins que se desactivan a la vez no dejan la plataforma sin ninguno', async () => {
    const a = await seedSuperAdmin('sar-race-a');
    const b = await seedSuperAdmin('sar-race-b');
    const service = app.get(SuperAdminService);
    for (let i = 0; i < 3; i += 1) {
      await db.superAdmin.updateMany({
        where: { id: { in: [a.id, b.id] } },
        data: { isActive: true, role: 'superadmin' },
      });
      const results = await Promise.allSettled([
        i === 2
          ? service.setRole({ actorId: a.id, targetId: b.id, role: 'support' })
          : service.setActive({ actorId: a.id, targetId: b.id, isActive: false }),
        i === 2
          ? service.setRole({ actorId: b.id, targetId: a.id, role: 'support' })
          : service.setActive({ actorId: b.id, targetId: a.id, isActive: false }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(
        await db.superAdmin.count({
          where: { id: { in: [a.id, b.id] }, isActive: true, role: 'superadmin' },
        }),
      ).toBeGreaterThanOrEqual(1);
    }
  });

  it('desactivar anula el enlace pendiente y reactivar obliga a elegir contraseña', async () => {
    const target = await signedIn('sar-react', 'support');
    await app.get(SuperAdminService).requestPasswordReset(target.admin.email);
    const oldLink = await linkFor(target.admin.email, 'contraseña');
    const url = `/admin/super-admins/${target.admin.id}/active`;
    await http().patch(url).set(boss.auth).send({ isActive: false }).expect(200);
    const reactivate = { isActive: true, actorPassword: boss.admin.password };
    const back = await http().patch(url).set(boss.auth).send(reactivate).expect(200);
    expect(back.body.emailSent).toBe(true);

    expect((await accept(oldLink)).status).toBe(400);
    expect((await login(target.admin.email, target.admin.password)).status).toBe(401);
    await accept(await linkFor(target.admin.email, 'vuelve a estar activa')).expect(204);
    expect((await login(target.admin.email, PASSWORD)).status).toBe(200);

    // Repetir lo que ya está no vuelve a registrar ni a avisar.
    await http().patch(url).set(boss.auth).send(reactivate).expect(200);
    expect(
      await db.superAdminAuditLog.count({
        where: { targetId: target.admin.id, action: 'admin.super_admin.reactivated' },
      }),
    ).toBe(1);
  });

  it('un superadmin quita la verificación en dos pasos a otra cuenta con su contraseña', async () => {
    const target = await seedSuperAdmin('sar-2fa');
    await db.superAdmin.update({
      where: { id: target.id },
      data: { twoFactorEnabled: true, twoFactorSecretEncrypted: 'x' },
    });
    await db.superAdminRecoveryCode.create({ data: { superAdminId: target.id, codeHash: 'x' } });
    const url = `/admin/super-admins/${target.id}/reset-two-factor`;
    const support = await signedIn('sar-2fa-support', 'support');
    await http().post(url).set(support.auth).send({ password: support.admin.password }).expect(403);
    const wrong = await http().post(url).set(boss.auth).send({ password: 'no-es-la-mia' });
    expect(wrong.body.code).toBe('wrong_password');
    const self = await http()
      .post(`/admin/super-admins/${boss.admin.id}/reset-two-factor`)
      .set(boss.auth)
      .send({ password: boss.admin.password });
    expect(self.body.code).toBe('cannot_modify_self');

    await http().post(url).set(boss.auth).send({ password: boss.admin.password }).expect(200);
    const entered = await login(target.email, target.password).expect(200);
    expect(entered.body.accessToken).toBeTruthy();
    expect(await db.superAdminRecoveryCode.count({ where: { superAdminId: target.id } })).toBe(0);
    expect(await eventually(() => notices(target.id, 'account.access_changed'))).toHaveLength(1);
  });

  it('el rescate del servidor recupera una cuenta desactivada, degradada y con 2FA', async () => {
    const lost = await seedSuperAdmin('sar-rescue');
    await db.superAdmin.update({
      where: { id: lost.id },
      data: {
        isActive: false,
        role: 'support',
        twoFactorEnabled: true,
        twoFactorSecretEncrypted: 'x',
      },
    });
    const result = await rescueSuperAdmin(db, {
      email: lost.email.toUpperCase(),
      reactivate: true,
      makeSuperadmin: true,
      resetTwoFactor: true,
      resetPassword: true,
      webBaseUrl: 'https://trasteros.example',
    });
    expect(result.warnings).toEqual([]);
    const token = result.passwordLink!.split('/admin/reset-password/')[1]!;
    await accept(token).expect(204);
    const entered = await login(lost.email, PASSWORD).expect(200);
    expect(entered.body.admin.role).toBe('superadmin');
    expect(
      await db.superAdminAuditLog.count({
        where: { targetId: lost.id, action: 'admin.super_admin.rescued' },
      }),
    ).toBe(1);
    await expect(rescueSuperAdmin(db, { email: lost.email, webBaseUrl: 'x' })).rejects.toThrow(
      'Indica qué hacer',
    );
  });

  it('al desactivar se ve lo que tiene, pasa a quien se elija y sale de las alertas', async () => {
    const leaving = await signedIn('sar-leaving', 'support');
    const heir = await seedSuperAdmin('sar-heir');
    const seller = await signedIn('sar-seller', 'sales');
    const owner = await registerVerifiedUser(app, 'sarwork');
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const ticket = await db.supportTicket.create({
      data: { tenantId: tenant.id, subject: 'Ayuda', assignedAdminId: leaving.admin.id },
    });
    const followup = await db.tenantFollowup.create({
      data: {
        tenantId: tenant.id,
        title: 'Llamar',
        dueDate: new Date('2031-01-10'),
        assignedToId: leaving.admin.id,
      },
    });
    const lead = await db.platformLead.create({
      data: { companyName: 'Lead huérfano', assignedToId: leaving.admin.id },
    });
    leadIds.push(lead.id);
    const leadFollowup = await db.platformLeadFollowup.create({
      data: {
        leadId: lead.id,
        title: 'Volver a llamar',
        dueDate: new Date('2031-01-10'),
        assignedToId: leaving.admin.id,
      },
    });
    const settings =
      (await db.platformAlertSettings.findFirst()) ??
      (await db.platformAlertSettings.create({ data: {} }));
    await db.platformAlertSettings.update({
      where: { id: settings.id },
      data: { alertEmail: `${leaving.admin.email}, otra@storageos.local` },
    });

    try {
      // Un ticket no se asigna a un comercial.
      const toSales = await http()
        .post(`/admin/support/tickets/${ticket.id}/assign`)
        .set(boss.auth)
        .send({ superAdminId: seller.admin.id });
      expect(toSales.body.code).toBe('invalid_assignee');

      const preview = await http()
        .get(`/admin/super-admins/${leaving.admin.id}/handover`)
        .set(boss.auth)
        .expect(200);
      expect(preview.body).toMatchObject({
        tickets: 1,
        tenantFollowups: 1,
        leads: 1,
        leadFollowups: 1,
        inAlertEmails: true,
      });
      const candidates = preview.body.candidates.map((c: { id: string }) => c.id);
      expect(candidates).toContain(heir.id);
      expect(candidates).not.toContain(seller.admin.id);

      const url = `/admin/super-admins/${leaving.admin.id}/active`;
      const bad = await http()
        .patch(url)
        .set(boss.auth)
        .send({ isActive: false, handoverToId: seller.admin.id });
      expect(bad.body.code).toBe('invalid_successor');

      await http()
        .patch(url)
        .set(boss.auth)
        .send({ isActive: false, handoverToId: heir.id, removeFromAlerts: true })
        .expect(200);
      const [t, f, l, lf, alerts] = await Promise.all([
        db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } }),
        db.tenantFollowup.findUniqueOrThrow({ where: { id: followup.id } }),
        db.platformLead.findUniqueOrThrow({ where: { id: lead.id } }),
        db.platformLeadFollowup.findUniqueOrThrow({ where: { id: leadFollowup.id } }),
        db.platformAlertSettings.findUniqueOrThrow({ where: { id: settings.id } }),
      ]);
      expect([t.assignedAdminId, f.assignedToId, l.assignedToId, lf.assignedToId]).toEqual([
        heir.id,
        heir.id,
        heir.id,
        heir.id,
      ]);
      expect(alerts.alertEmail).toBe('otra@storageos.local');

      // Sin destinatario, queda sin asignar.
      await http()
        .patch(`/admin/super-admins/${heir.id}/active`)
        .set(boss.auth)
        .send({ isActive: false })
        .expect(200);
      const orphan = await db.supportTicket.findUniqueOrThrow({ where: { id: ticket.id } });
      expect(orphan.assignedAdminId).toBeNull();
      const orphanLead = await db.platformLeadFollowup.findUniqueOrThrow({
        where: { id: leadFollowup.id },
      });
      expect(orphanLead.assignedToId).toBeNull();
    } finally {
      await db.platformAlertSettings.update({
        where: { id: settings.id },
        data: { alertEmail: settings.alertEmail },
      });
    }
  });

  it('dar acceso total avisa a todos los superadmins, también a quien lo hace', async () => {
    const actor = await signedIn('sar-grant');
    const created = await http()
      .post('/admin/super-admins')
      .set(actor.auth)
      .send({
        email: emailFor('grant'),
        fullName: 'Acceso Total',
        role: 'superadmin',
        actorPassword: actor.admin.password,
      })
      .expect(201);
    expect(created.body.id).toBeTruthy();
    const mine = await eventually(() => notices(actor.admin.id, 'team.delicate_action'));
    expect(mine).toHaveLength(1);
    expect(await eventually(() => notices(boss.admin.id, 'team.delicate_action'))).not.toEqual([]);
  });

  it('sesiones: marca la propia, cierra una sola de otra persona y le avisa', async () => {
    const target = await signedIn('sar-sessions', 'support');
    const other = await login(target.admin.email, target.admin.password).expect(200);

    const own = await http()
      .get(`/admin/super-admins/${boss.admin.id}/sessions`)
      .set(boss.auth)
      .set('Cookie', boss.cookie)
      .expect(200);
    expect(own.body.filter((s: { current: boolean }) => s.current)).toHaveLength(1);

    const url = `/admin/super-admins/${target.admin.id}/sessions`;
    const open = await http().get(url).set(boss.auth).expect(200);
    expect(open.body).toHaveLength(2);
    await http().delete(`${url}/${open.body[0].id}`).set(boss.auth).expect(204);
    expect((await http().get(url).set(boss.auth)).body).toHaveLength(1);
    const told = await eventually(() => notices(target.admin.id, 'account.access_changed'));
    expect(told[0]!.title).toContain('ha cerrado una de tus sesiones');

    // Cerrar todas deja sin valor al instante el acceso, aunque sea del mismo segundo.
    const fresh = await login(target.admin.email, target.admin.password).expect(200);
    await http()
      .post(`/admin/super-admins/${target.admin.id}/revoke-sessions`)
      .set(boss.auth)
      .expect(200);
    await http().get('/admin/auth/me').set(bearer(fresh.body.accessToken)).expect(401);
    await http().get('/admin/auth/me').set(bearer(other.body.accessToken)).expect(401);
  });

  it('una renovación repetida no deja sesiones fantasma en la lista', async () => {
    const target = await signedIn('sar-fork', 'support');
    const refresh = (cookie: string) =>
      http().post('/admin/auth/refresh').set('Cookie', cookie).expect(200);
    await refresh(target.cookie);
    const kept = await refresh(target.cookie); // dentro del margen: sesión hermana
    await refresh(refreshCookie(kept.headers));
    const open = await http()
      .get(`/admin/super-admins/${target.admin.id}/sessions`)
      .set(boss.auth)
      .expect(200);
    expect(open.body).toHaveLength(1);
    const list = await http().get('/admin/super-admins').set(boss.auth).expect(200);
    const row = list.body.find((a: { id: string }) => a.id === target.admin.id);
    expect(new Date(row.lastActiveAt).getTime()).toBeGreaterThan(
      new Date(row.lastLoginAt).getTime(),
    );
  });

  it('corrige el nombre y el email de una cuenta', async () => {
    const target = await seedSuperAdmin('sar-edit');
    const email = emailFor('edited');
    const url = `/admin/super-admins/${target.id}`;
    const res = await http()
      .patch(url)
      .set(boss.auth)
      .send({ fullName: 'Nombre Corregido', email, actorPassword: boss.admin.password })
      .expect(200);
    // El nombre cambia ya; el email, cuando lo confirmen desde la dirección nueva.
    expect(res.body).toMatchObject({
      fullName: 'Nombre Corregido',
      email: target.email,
      pendingEmail: email,
    });
    const taken = await http()
      .patch(url)
      .set(boss.auth)
      .send({ email: boss.admin.email, actorPassword: boss.admin.password });
    expect(taken.status).toBe(409);
  });

  it('la migración solo deja pendientes las invitaciones que nadie ha usado', async () => {
    const make = async (name: string, invited: boolean) => {
      const row = await db.superAdmin.create({
        data: { email: emailFor(name), passwordHash: 'x', fullName: name, role: 'support' },
      });
      await db.superAdminAuditLog.create({
        data: { action: 'admin.super_admin.created', targetId: row.id, changes: { invited } },
      });
      return row.id;
    };
    const unused = await make('mig-unused', true);
    const manual = await make('mig-manual', false);
    const accepted = await make('mig-accepted', true);
    await db.superAdminAuditLog.create({
      data: { action: 'admin.password.reset', superAdminId: accepted },
    });
    const sql = readFileSync(
      join(
        __dirname,
        '../../../packages/database/prisma/migrations/20270525100000_super_admin_invitations/migration.sql',
      ),
      'utf8',
    );
    await db.$executeRawUnsafe(
      sql.slice(sql.indexOf('UPDATE "super_admins"')).replace(/;\s*$/, ''),
    );
    const state = async (id: string) =>
      db.superAdmin.findUniqueOrThrow({
        where: { id },
        select: { isActive: true, invitedAt: true },
      });
    expect(await state(unused)).toMatchObject({ isActive: false });
    expect((await state(unused)).invitedAt).not.toBeNull();
    expect(await state(manual)).toEqual({ isActive: true, invitedAt: null });
    expect(await state(accepted)).toEqual({ isActive: true, invitedAt: null });
    expect((await state(boss.admin.id)).isActive).toBe(true);
  });

  it('la cuenta inicial no se crea con una contraseña con la que no se podría entrar', async () => {
    const email = emailFor('boot');
    const input = { email, fullName: 'Inicial' };
    expect(await ensureBootstrapSuperAdmin(db, { ...input, password: 'corta' })).toBe(
      'invalid_password',
    );
    expect(await db.superAdmin.findUnique({ where: { email } })).toBeNull();
    expect(await ensureBootstrapSuperAdmin(db, { ...input, password: PASSWORD })).toBe('created');
    const row = await db.superAdmin.findUniqueOrThrow({ where: { email } });
    expect(await db.superAdminAuditLog.count({ where: { targetId: row.id } })).toBe(1);
    expect(await ensureBootstrapSuperAdmin(db, { ...input, password: PASSWORD })).toBe('exists');
  });
});
