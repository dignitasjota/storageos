import { getQueueToken } from '@nestjs/bullmq';
import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { SystemWatchService } from '../src/modules/admin/system-watch.service';
import { QUEUE_BILLING } from '../src/modules/queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../src/modules/queues/workers-heartbeat.cron';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

interface EmailJob {
  data: { to: string; kind?: string; subject: string; text: string; aboutTenantId?: string };
}
interface TestQueue {
  pause(): Promise<void>;
  resume(): Promise<void>;
  drain(delayed?: boolean): Promise<void>;
  getJobs(types: string[]): Promise<EmailJob[]>;
}

/**
 * Mejoras de «Estado del servicio» (2026-12-11): cronología de cada incidencia y
 * corregir sus horas, correo opcional a los propietarios, página pública,
 * mantenimientos programados y el enlace desde las alertas del sistema.
 */
describe('Estado del servicio: mejoras (e2e)', () => {
  let app: INestApplication;
  let auth: { Authorization: string };
  let adminEmail: string;
  let owner: VerifiedUser;
  let demo: VerifiedUser;
  let cancelled: VerifiedUser;
  let emailQueue: TestQueue;

  const http = () => request(app.getHttpServer());
  const publish = (body: Record<string, unknown>) =>
    http().put('/admin/service-status').set(auth).send(body);
  const adminStatus = async () =>
    (await http().get('/admin/service-status').set(auth).expect(200)).body;
  const publicStatus = async () => (await http().get('/platform-status').expect(200)).body;
  const tenantStatus = async (token: string) =>
    (await http().get('/support/service-status').set(bearer(token)).expect(200)).body;
  const statusEmails = async () =>
    (await emailQueue.getJobs(['paused', 'waiting', 'prioritized', 'delayed'])).filter(
      (j) => j.data.kind === 'service_status',
    );

  async function reset() {
    await withAdminDb(async (db) => {
      await db.platformBanner.deleteMany({});
      await db.platformMaintenance.deleteMany({});
      await db.platformServiceIncident.deleteMany({});
      await db.platformServiceStatus.deleteMany({});
    });
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await reset();
    app = await createTestApp();
    emailQueue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    const admin = await seedSuperAdmin('estmej');
    adminEmail = admin.email;
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
    auth = bearer(login.body.accessToken as string);
    owner = await registerVerifiedUser(app, 'estown', { tenantName: 'Negocio Secreto' });
    demo = await registerVerifiedUser(app, 'estdem');
    cancelled = await registerVerifiedUser(app, 'estbaja');
    await withAdminDb(async (db) => {
      await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: [DEMO_TENANT_TAG] } });
      await db.tenant.update({ where: { id: cancelled.tenantId }, data: { status: 'cancelled' } });
    });
    // Los correos se quedan en la cola para poder contarlos.
    await emailQueue.pause();
    await emailQueue.drain(true);
  }, 180_000);

  afterEach(async () => {
    await reset();
    await emailQueue.drain(true);
  });

  afterAll(async () => {
    await emailQueue.resume();
    await app.close();
    await reset();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('guarda cada actualización y la nota de cierre', async () => {
    await publish({ status: 'degraded', message: 'Informes lentos' }).expect(200);
    await publish({ status: 'incident', message: 'Informes caídos' }).expect(200);
    // Publicar lo mismo (solo cambia el banner) no añade nada.
    await publish({ status: 'incident', message: 'Informes caídos', showBanner: false }).expect(
      200,
    );
    expect((await tenantStatus(owner.accessToken)).updates).toHaveLength(2);

    const done = (await publish({ status: 'ok', message: 'Era el disco, ya está' }).expect(200))
      .body;
    expect(done.message).toBeNull();
    const updates = done.incidents[0].updates as { status: string; message: string | null }[];
    expect(updates.map((u) => [u.status, u.message])).toEqual([
      ['ok', 'Era el disco, ya está'],
      ['incident', 'Informes caídos'],
      ['degraded', 'Informes lentos'],
    ]);
    const seen = await tenantStatus(owner.accessToken);
    expect(seen.resolvedAt).toEqual(expect.any(String));
    expect(seen.updates[0].message).toBe('Era el disco, ya está');
  });

  it('deja corregir las horas, sin contradecir la cronología', async () => {
    const opened = (await publish({ status: 'incident', message: 'Fallan los cobros' }).expect(200))
      .body;
    const id = opened.incidents[0].id as string;
    const correct = (body: Record<string, unknown>) =>
      http().patch(`/admin/service-status/incidents/${id}`).set(auth).send(body);

    expect((await correct({ resolvedAt: iso(-HOUR) }).expect(400)).body.code).toBe('incident_open');
    expect((await correct({ startedAt: iso(HOUR) }).expect(400)).body.code).toBe(
      'invalid_incident_dates',
    );
    const earlier = iso(-5 * HOUR);
    const moved = (await correct({ startedAt: earlier }).expect(200)).body;
    expect(moved.since).toBe(earlier);
    expect(moved.incidents[0].updates[0].at).toBe(earlier);

    await publish({ status: 'ok' }).expect(200);
    expect((await correct({ resolvedAt: iso(-6 * HOUR) }).expect(400)).body.code).toBe(
      'invalid_incident_dates',
    );
    const end = iso(-4 * HOUR);
    const fixed = (await correct({ resolvedAt: end }).expect(200)).body;
    expect(fixed.incidents[0]).toMatchObject({ startedAt: earlier, resolvedAt: end });
    expect(fixed.incidents[0].updates[0]).toMatchObject({ status: 'ok', at: end });
  });

  it('solo escribe a los propietarios si se marca, al abrir y al resolver', async () => {
    await publish({ status: 'incident', message: 'Fallan los cobros' }).expect(200);
    await publish({ status: 'ok' }).expect(200);
    expect(await statusEmails()).toEqual([]);

    const opened = (
      await publish({
        status: 'incident',
        message: 'Fallan los accesos',
        emailOwners: true,
      }).expect(200)
    ).body;
    const first = await statusEmails();
    expect(opened.ownersEmail.recipients).toBe(first.length);
    expect(opened.ownerEmailCount).toBe(first.length);
    expect(opened.incidents.find((i: { resolvedAt: null }) => !i.resolvedAt)).toMatchObject({
      openedEmailCount: first.length,
      resolvedEmailCount: null,
    });
    const to = first.map((j) => j.data.to);
    expect(to).toContain(owner.email.toLowerCase());
    expect(to).not.toContain(demo.email.toLowerCase());
    expect(to).not.toContain(cancelled.email.toLowerCase());
    const mine = first.find((j) => j.data.to === owner.email.toLowerCase())!;
    expect(mine.data).toMatchObject({ aboutTenantId: owner.tenantId });
    expect(mine.data.text).toContain('Fallan los accesos');
    expect(mine.data.text).toContain('/estado');

    // Una actualización intermedia no escribe a nadie, aunque se pida.
    await emailQueue.drain(true);
    const middle = (
      await publish({ status: 'incident', message: 'Seguimos', emailOwners: true }).expect(200)
    ).body;
    expect(middle.ownersEmail).toBeUndefined();
    expect(await statusEmails()).toEqual([]);

    const done = (
      await publish({ status: 'ok', message: 'Arreglado', emailOwners: true }).expect(200)
    ).body;
    expect(done.ownersEmail.recipients).toBe((await statusEmails()).length);
    expect((await statusEmails())[0]!.data.subject).toContain('Resuelto');
  });

  it('la página pública enseña la incidencia sin datos de nadie', async () => {
    expect(await publicStatus()).toMatchObject({ status: 'ok', current: null, recent: [] });
    // Una antigua, escrita antes de que hubiera página pública.
    await withAdminDb((db) =>
      db.platformServiceIncident.create({
        data: {
          status: 'degraded',
          message: 'Solo para clientes',
          startedAt: new Date(Date.now() - 48 * HOUR),
          resolvedAt: new Date(Date.now() - 47 * HOUR),
          isPublic: false,
        },
      }),
    );
    await publish({ status: 'incident', message: 'Fallan los cobros' }).expect(200);
    const open = await publicStatus();
    expect(open.status).toBe('incident');
    expect(open.current.updates).toEqual([
      { status: 'incident', message: 'Fallan los cobros', at: expect.any(String) },
    ]);
    await publish({ status: 'ok' }).expect(200);
    const after = await publicStatus();
    expect(after.recent).toHaveLength(1);
    const text = JSON.stringify([open, after]);
    for (const secret of ['Test estmej', 'Negocio Secreto', owner.email, 'Solo para clientes']) {
      expect(text).not.toContain(secret);
    }
  });

  it('un mantenimiento se anuncia con su banner, antes y durante, y se retira', async () => {
    const window = (startsIn: number, endsIn: number, announceHours = 48) => ({
      message: 'Actualizamos la base de datos',
      startsAt: iso(startsIn),
      endsAt: iso(endsIn),
      announceHours,
    });
    const create = (body: Record<string, unknown>) =>
      http().post('/admin/service-status/maintenances').set(auth).send(body);
    const banners = async () =>
      (await http().get('/admin/platform/banners').set(auth).expect(200)).body as {
        id: string;
        source: string;
        state: string;
        message: string;
      }[];

    expect((await create(window(-3 * HOUR, -HOUR)).expect(400)).body.code).toBe(
      'maintenance_in_past',
    );
    // Dentro de un mes: aún no se anuncia.
    const far = (await create(window(720 * HOUR, 722 * HOUR)).expect(201)).body;
    expect(far.phase).toBe('scheduled');
    expect((await publicStatus()).maintenances).toEqual([]);

    const soon = (await create(window(HOUR, 3 * HOUR)).expect(201)).body;
    expect(soon.phase).toBe('announced');
    expect((await publicStatus()).maintenances).toHaveLength(1);
    expect((await tenantStatus(owner.accessToken)).maintenances).toHaveLength(1);
    expect((await tenantStatus(demo.accessToken)).maintenances).toEqual([]);
    const shown = await http().get('/platform-banner').set(bearer(owner.accessToken)).expect(200);
    expect(JSON.stringify(shown.body)).toContain('Mantenimiento programado');

    const live = (await banners()).find((b) => b.state === 'live')!;
    expect(live.source).toBe('maintenance');
    const del = await http().delete(`/admin/platform/banners/${live.id}`).set(auth).expect(400);
    expect(del.body.code).toBe('banner_managed_by_maintenance');

    // Se adelanta: ya está en marcha.
    const running = (
      await http()
        .put(`/admin/service-status/maintenances/${soon.id}`)
        .set(auth)
        .send(window(-HOUR, 2 * HOUR))
        .expect(200)
    ).body;
    expect(running.phase).toBe('in_progress');
    expect((await banners()).find((b) => b.state === 'live')!.message).toContain(
      'Mantenimiento en marcha',
    );
    await http().post(`/admin/service-status/maintenances/${soon.id}/cancel`).set(auth).expect(400);
    const finished = await http()
      .post(`/admin/service-status/maintenances/${soon.id}/finish`)
      .set(auth)
      .expect(200);
    expect(finished.body.phase).toBe('done');
    expect((await banners()).filter((b) => b.state === 'live')).toEqual([]);
    expect((await publicStatus()).maintenances).toEqual([]);

    await http().post(`/admin/service-status/maintenances/${far.id}/cancel`).set(auth).expect(200);
    expect(
      (await adminStatus()).maintenances.map((m: { phase: string }) => m.phase).sort(),
    ).toEqual(['cancelled', 'done']);
    expect((await banners()).filter((b) => b.state === 'scheduled')).toEqual([]);
    // Sin correos: un mantenimiento no escribe a nadie.
    expect(await statusEmails()).toEqual([]);
  });

  it('las alertas del sistema enlazan a Estado del servicio', async () => {
    await withAdminDb(async (db) => {
      await db.securityAlertState.deleteMany({ where: { kind: 'system' } });
      await db.platformAlertSettings.updateMany({ data: { alertEmail: adminEmail } });
    });
    // Sin señal del worker (otra suite, o el arranque de esta app, la deja en Redis).
    const client = await app.get<{ client: Promise<{ del(k: string): Promise<number> }> }>(
      getQueueToken(QUEUE_BILLING),
    ).client;
    await client.del(WORKERS_HEARTBEAT_KEY);
    const { problems } = await app.get(SystemWatchService).check();
    expect(problems.length).toBeGreaterThan(0);
    const mail = await waitForEmail(adminEmail, { subjectIncludes: 'revisar el sistema' });
    expect(mail.Text).toContain('/admin/service-status');
  });
});
