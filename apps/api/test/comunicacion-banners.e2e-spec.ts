import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import request from 'supertest';

import { DataRetentionService } from '../src/modules/data-retention/data-retention.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/**
 * Arreglos de «Banners y avisos» y de las notificaciones del super admin
 * (revisión de Comunicación, 2026-12-05): orden por nivel, cierre por usuario
 * en el servidor, público por situación real, sin la demo, auditoría con el
 * texto, notificaciones leídas por persona y su retención.
 */
describe('Comunicación: banners y notificaciones del super admin (e2e)', () => {
  let app: INestApplication;
  let boss: { auth: { Authorization: string }; id: string };
  let support: { auth: { Authorization: string }; id: string };

  const http = () => request(app.getHttpServer());

  async function adminLogin(prefix: string, role: 'superadmin' | 'support' = 'superadmin') {
    const seeded = await seedSuperAdmin(prefix);
    if (role !== 'superadmin') {
      await withAdminDb((db) => db.superAdmin.update({ where: { id: seeded.id }, data: { role } }));
    }
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: seeded.email, password: seeded.password });
    expect(login.status).toBeLessThan(300);
    return { auth: bearer(login.body.accessToken as string), id: seeded.id };
  }

  const createBanner = (body: Record<string, unknown>) =>
    http().post('/admin/platform/banners').set(boss.auth).send(body);

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await withAdminDb((db) => db.platformBanner.deleteMany({}));
    app = await createTestApp();
    boss = await adminLogin('cbanboss');
    support = await adminLogin('cbansup', 'support');
  });

  afterEach(async () => {
    await withAdminDb((db) => db.platformBanner.deleteMany({}));
  });

  afterAll(async () => {
    await app.close();
    await withAdminDb((db) =>
      db.superAdminNotification.deleteMany({ where: { type: { startsWith: 'e2e.' } } }),
    );
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('M1: un crítico va antes que un informativo aunque este tenga más prioridad o se edite', async () => {
    const owner = await registerVerifiedUser(app, 'cbanlevel');
    const info = await createBanner({ message: 'Nueva función de informes', priority: 100 }).expect(
      201,
    );
    const crit = await createBanner({
      message: 'Cobros con tarjeta caídos',
      level: 'critical',
      priority: 0,
    }).expect(201);
    // Corregir una errata del informativo no lo pone delante.
    await http()
      .put(`/admin/platform/banners/${info.body.id}`)
      .set(boss.auth)
      .send({ message: 'Nueva función de informes.', priority: 100 })
      .expect(200);
    const seen = await http().get('/platform-banner').set(bearer(owner.accessToken)).expect(200);
    expect(seen.body.message).toBe('Cobros con tarjeta caídos');
    const list = await http().get('/platform-banner/list').set(bearer(owner.accessToken));
    expect(list.body.items.map((b: { id: string }) => b.id)).toEqual([crit.body.id, info.body.id]);

    // El panel admin dice que el informativo queda tapado (hasta que lo cierren no, por el crítico: siempre).
    const admin = await http().get('/admin/platform/banners').set(boss.auth).expect(200);
    const infoRow = admin.body.find((b: { id: string }) => b.id === info.body.id);
    expect(infoRow.shadowedBy).toMatchObject({ id: crit.body.id, dismissible: false });
    expect(admin.body[0].id).toBe(crit.body.id);
  });

  it('M2 + decisión 4: cerrar uno enseña el siguiente; el cierre es por usuario y en el servidor', async () => {
    const owner = await registerVerifiedUser(app, 'cbandis');
    const ownerAuth = bearer(owner.accessToken);
    const first = await createBanner({
      message: 'Aviso para todos',
      level: 'warning',
      priority: 50,
    }).expect(201);
    const second = await createBanner({ message: 'Mantenimiento el domingo', priority: 10 }).expect(
      201,
    );
    // Un crítico no se cierra.
    const crit = await createBanner({ message: 'Crítico cerrado no', level: 'critical' }).expect(
      201,
    );
    await http().post(`/platform-banner/${crit.body.id}/dismiss`).set(ownerAuth).expect(400);
    await http().delete(`/admin/platform/banners/${crit.body.id}`).set(boss.auth).expect(204);

    expect((await http().get('/platform-banner').set(ownerAuth)).body.id).toBe(first.body.id);
    await http().post(`/platform-banner/${first.body.id}/dismiss`).set(ownerAuth).expect(204);
    // Al cerrar el primero aparece el siguiente (antes no salía ninguno).
    expect((await http().get('/platform-banner').set(ownerAuth)).body.id).toBe(second.body.id);
    await http().post(`/platform-banner/${second.body.id}/dismiss`).set(ownerAuth).expect(204);
    // Cerrar el segundo no hace olvidar el primero.
    const none = await http().get('/platform-banner/list').set(ownerAuth);
    expect(none.body.items).toEqual([]);

    // Otro usuario del mismo negocio los sigue viendo.
    const email = `cban-mgr-${Date.now()}@e2e.local`;
    await http().post('/invitations').set(ownerAuth).send({ email, role: 'manager' }).expect(201);
    const mail = await waitForEmail(email, { subjectIncludes: 'invitado' });
    const accepted = await http()
      .post(`/invitations/token/${extractToken(mail.Text, '/invite')}/accept`)
      .send({ fullName: 'Gestor', password: 'Passw0rd!' })
      .expect(200);
    const mgr = await http().get('/platform-banner/list').set(bearer(accepted.body.accessToken));
    expect(mgr.body.items.map((b: { id: string }) => b.id)).toEqual([
      first.body.id,
      second.body.id,
    ]);

    // Guardar sin cambiar el texto (solo la prioridad) no lo vuelve a enseñar.
    await http()
      .put(`/admin/platform/banners/${first.body.id}`)
      .set(boss.auth)
      .send({ message: 'Aviso para todos', level: 'warning', priority: 60 })
      .expect(200);
    expect((await http().get('/platform-banner/list').set(ownerAuth)).body.items).toEqual([]);
    // Un cambio del texto sí.
    await http()
      .put(`/admin/platform/banners/${first.body.id}`)
      .set(boss.auth)
      .send({ message: 'Aviso para todos (corregido)', level: 'warning', priority: 60 })
      .expect(200);
    expect((await http().get('/platform-banner').set(ownerAuth)).body.id).toBe(first.body.id);
    // Y «volver a enseñarlo» sin cambiar el texto, también.
    await http()
      .put(`/admin/platform/banners/${second.body.id}`)
      .set(boss.auth)
      .send({ message: 'Mantenimiento el domingo', priority: 10, showAgain: true })
      .expect(200);
    const back = await http().get('/platform-banner/list').set(ownerAuth);
    expect(back.body.items.map((b: { id: string }) => b.id)).toContain(second.body.id);

    // El panel admin cuenta los cierres posteriores al último cambio.
    await http().post(`/platform-banner/${first.body.id}/dismiss`).set(ownerAuth).expect(204);
    const admin = await http().get('/admin/platform/banners').set(boss.auth);
    expect(admin.body.find((b: { id: string }) => b.id === first.body.id).dismissedCount).toBe(1);
  });

  it('cerrar durante una sesión de soporte no se guarda para el propietario', async () => {
    const owner = await registerVerifiedUser(app, 'cbanimp');
    const banner = await createBanner({ message: 'Aviso al impersonar' }).expect(201);
    const entered = await http()
      .post(`/admin/tenants/${owner.tenantId}/impersonate`)
      .set(boss.auth)
      .send({ reason: 'Revisar el aviso del cliente', readOnly: true });
    expect(entered.status).toBeLessThan(300);
    await http()
      .post(`/platform-banner/${banner.body.id}/dismiss`)
      .set(bearer(entered.body.accessToken))
      .expect(204);
    const seen = await http().get('/platform-banner').set(bearer(owner.accessToken));
    expect(seen.body.id).toBe(banner.body.id);
  });

  it('público por situación: sin estados ni la demo ni los dados de baja; impago y baja a propósito', async () => {
    const active = await registerVerifiedUser(app, 'cbanact');
    const due = await registerVerifiedUser(app, 'cbandue');
    const gone = await registerVerifiedUser(app, 'cbangone');
    const demo = await registerVerifiedUser(app, 'cbandemo');
    await setTenantPlan(active.slug, 'pro');
    await setTenantPlan(due.slug, 'pro');
    await withAdminDb(async (db) => {
      await db.tenant.update({ where: { id: active.tenantId }, data: { status: 'active' } });
      await db.tenant.update({ where: { id: due.tenantId }, data: { status: 'active' } });
      await db.tenantSubscription.update({
        where: { tenantId: due.tenantId },
        data: { status: 'past_due' },
      });
      await db.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
      await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: ['demo'] } });
    });

    const general = await createBanner({ message: 'Para todos' }).expect(201);
    const toDue = await createBanner({
      message: 'Tienes un pago pendiente',
      level: 'warning',
      statuses: ['past_due'],
    }).expect(201);
    const toGone = await createBanner({
      message: 'Para los de baja',
      statuses: ['cancelled'],
    }).expect(201);

    const ids = async (token: string) =>
      (await http().get('/platform-banner/list').set(bearer(token))).body.items.map(
        (b: { id: string }) => b.id,
      );
    expect(await ids(active.accessToken)).toEqual([general.body.id]);
    expect(await ids(due.accessToken)).toEqual([toDue.body.id, general.body.id]);
    expect(await ids(gone.accessToken)).toEqual([toGone.body.id]);
    expect(await ids(demo.accessToken)).toEqual([]);

    const admin = await http().get('/admin/platform/banners').set(boss.auth);
    const row = admin.body.find((b: { id: string }) => b.id === toDue.body.id);
    expect(row.reach).toBeGreaterThanOrEqual(1);
    expect(row.state).toBe('live');
  });

  it('migración: los banners guardados con «Activos» o «En prueba» siguen llegando a la prueba vencida en solo lectura', async () => {
    const expired = await registerVerifiedUser(app, 'cbanexp');
    const live = await registerVerifiedUser(app, 'cbanlive');
    await withAdminDb(async (db) => {
      // Prueba vencida sin pagar (como la deja la tarea diaria): tenant
      // «active» con la suscripción «expired» = situación «Solo lectura».
      await db.tenant.update({
        where: { id: expired.tenantId },
        data: { status: 'active', trialEndsAt: null },
      });
      await db.tenantSubscription.update({
        where: { tenantId: expired.tenantId },
        data: { status: 'expired' },
      });
      await db.tenant.update({ where: { id: live.tenantId }, data: { status: 'trial' } });
    });
    // Banners guardados antes, con los estados antiguos del tenant.
    const legacy = await withAdminDb(async (db) => {
      const trial = await db.platformBanner.create({
        data: { message: 'Para las pruebas', statuses: ['trial'], enabled: true },
      });
      const active = await db.platformBanner.create({
        data: { message: 'Para los activos', statuses: ['active'], enabled: true },
      });
      // Los pasos 4 y 5 de la migración, tal cual están en el fichero.
      const sql = readFileSync(
        join(
          __dirname,
          '../../../packages/database/prisma/migrations/20270509130000_banner_dismissals_admin_notification_reads/migration.sql',
        ),
        'utf8',
      );
      const steps = sql
        .slice(sql.indexOf('-- 4)'))
        .split(';')
        .map((st) => st.replace(/^\s*--.*$/gm, '').trim())
        .filter((st) => st.startsWith('UPDATE'));
      expect(steps).toHaveLength(2);
      for (const st of steps) await db.$executeRawUnsafe(st);
      return {
        trial: await db.platformBanner.findUniqueOrThrow({ where: { id: trial.id } }),
        active: await db.platformBanner.findUniqueOrThrow({ where: { id: active.id } }),
      };
    });
    expect([...legacy.trial.statuses].sort()).toEqual(['read_only', 'trial']);
    expect([...legacy.active.statuses].sort()).toEqual(['active', 'past_due', 'read_only']);

    const ids = async (token: string) =>
      (await http().get('/platform-banner/list').set(bearer(token))).body.items.map(
        (b: { id: string }) => b.id,
      );
    // La prueba vencida (solo lectura) los sigue viendo los dos.
    expect((await ids(expired.accessToken)).sort()).toEqual(
      [legacy.trial.id, legacy.active.id].sort(),
    );
    // Una prueba en marcha sigue viendo el de «En prueba».
    expect(await ids(live.accessToken)).toEqual([legacy.trial.id]);
  });

  it('planes que no existen, fechas y estado programado o terminado', async () => {
    const bad = await createBanner({ message: 'Plan inventado', plans: ['no-existe-xyz'] });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_plan');

    const scheduled = await createBanner({
      message: 'Mañana',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
    }).expect(201);
    expect(scheduled.body.state).toBe('scheduled');
    const ended = await createBanner({
      message: 'Ayer',
      startsAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() - 86_400_000).toISOString(),
    }).expect(201);
    expect(ended.body.state).toBe('ended');
    // Quitar la fecha de fin (null) lo deja sin fin.
    const cleared = await http()
      .put(`/admin/platform/banners/${ended.body.id}`)
      .set(boss.auth)
      .send({ message: 'Ayer', startsAt: null, endsAt: null })
      .expect(200);
    expect(cleared.body.state).toBe('live');
    // Fechas con zonas distintas se comparan como instantes.
    await createBanner({
      message: 'Zonas',
      startsAt: '2030-01-01T10:00:00+02:00',
      endsAt: '2030-01-01T09:00:00Z',
    }).expect(201);
  });

  it('M4: el registro de acciones guarda el texto del banner, también al borrarlo', async () => {
    const created = await createBanner({ message: 'Texto que debe quedar' }).expect(201);
    await http().delete(`/admin/platform/banners/${created.body.id}`).set(boss.auth).expect(204);
    await new Promise((r) => setTimeout(r, 300));
    const rows = await withAdminDb((db) =>
      db.superAdminAuditLog.findMany({
        where: {
          action: { in: ['admin.platform.banner_created', 'admin.platform.banner_deleted'] },
          targetId: created.body.id,
        },
        orderBy: { occurredAt: 'asc' },
      }),
    );
    const createdLog = rows.find((r) => r.action === 'admin.platform.banner_created');
    const deletedLog = rows.find((r) => r.action === 'admin.platform.banner_deleted');
    expect(JSON.stringify(createdLog?.changes)).toContain('Texto que debe quedar');
    expect(deletedLog?.targetId).toBe(created.body.id);
    expect(JSON.stringify(deletedLog?.changes)).toContain('Texto que debe quedar');
  });

  it('M3: las notificaciones del equipo se leen por persona; «Sin leer» no se salta ninguna', async () => {
    await withAdminDb(async (db) => {
      await db.superAdminNotification.deleteMany({});
      for (let i = 1; i <= 5; i++) {
        await db.superAdminNotification.create({
          data: {
            type: 'e2e.team',
            title: `n${i}`,
            createdAt: new Date(Date.now() - (10 - i) * 1000),
          },
        });
      }
    });
    const count = async (auth: { Authorization: string }) =>
      (await http().get('/admin/platform/notifications/unread-count').set(auth)).body.count;
    expect(await count(boss.auth)).toBe(5);
    expect(await count(support.auth)).toBe(5);

    // Paginación de «Sin leer» con una leída entre medias.
    const p1 = await http()
      .get('/admin/platform/notifications/page?unread=true&limit=2')
      .set(boss.auth)
      .expect(200);
    expect(p1.body.items.map((n: { title: string }) => n.title)).toEqual(['n5', 'n4']);
    const n4 = p1.body.items[1].id as string;
    await http().post(`/admin/platform/notifications/${n4}/read`).set(boss.auth).expect(204);
    const p2 = await http()
      .get(`/admin/platform/notifications/page?unread=true&limit=2&cursor=${p1.body.nextCursor}`)
      .set(boss.auth)
      .expect(200);
    expect(p2.body.items.map((n: { title: string }) => n.title)).toEqual(['n3', 'n2']);

    // Soporte marca todas: el jefe sigue con las suyas sin leer.
    await http().post('/admin/platform/notifications/read-all').set(support.auth).expect(204);
    expect(await count(support.auth)).toBe(0);
    expect(await count(boss.auth)).toBe(4);
    const list = await http().get('/admin/platform/notifications').set(boss.auth);
    const read = list.body.find((n: { id: string }) => n.id === n4);
    expect(read.readAt).toEqual(expect.any(String));
    expect(list.body.filter((n: { readAt: string | null }) => n.readAt === null)).toHaveLength(4);
  });

  it('M5: las notificaciones del super admin se borran a los 180 días', async () => {
    const [old, recent] = await withAdminDb(async (db) => [
      await db.superAdminNotification.create({
        data: {
          type: 'e2e.old',
          title: 'vieja',
          createdAt: new Date(Date.now() - 181 * 86_400_000),
        },
      }),
      await db.superAdminNotification.create({
        data: {
          type: 'e2e.old',
          title: 'reciente',
          createdAt: new Date(Date.now() - 170 * 86_400_000),
        },
      }),
    ]);
    await app.get(DataRetentionService).runCleanup();
    const left = await withAdminDb((db) =>
      db.superAdminNotification.findMany({ where: { id: { in: [old.id, recent.id] } } }),
    );
    expect(left.map((n) => n.id)).toEqual([recent.id]);
  });
});
