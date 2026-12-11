import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/**
 * Arreglos de «Estado del servicio» (2026-12-11): una sola incidencia abierta
 * aunque se publique a la vez, no pisar lo que publicó otra persona, la casilla
 * del banner marcada en cada incidencia nueva, el banner en curso no se borra
 * desde Banners y lo que ve el negocio (demo, «resuelto»).
 */
describe('Estado del servicio: arreglos (e2e)', () => {
  let app: INestApplication;
  let auth: { Authorization: string };

  const http = () => request(app.getHttpServer());
  const publish = (body: Record<string, unknown>) =>
    http().put('/admin/service-status').set(auth).send(body);
  const adminStatus = async () =>
    (await http().get('/admin/service-status').set(auth).expect(200)).body;
  const openIncidents = () =>
    withAdminDb((db) => db.platformServiceIncident.count({ where: { resolvedAt: null } }));

  async function reset() {
    await withAdminDb(async (db) => {
      await db.platformBanner.deleteMany({});
      await db.platformServiceIncident.deleteMany({});
      await db.platformServiceStatus.deleteMany({});
    });
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await reset();
    app = await createTestApp();
    const admin = await seedSuperAdmin('estsrv');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: admin.email, password: admin.password })
      .expect(200);
    auth = bearer(login.body.accessToken as string);
  });

  afterEach(async () => {
    await reset();
  });

  afterAll(async () => {
    await app.close();
    await reset();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('publicar varias veces a la vez abre una sola incidencia y un solo banner', async () => {
    await adminStatus();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        publish({ status: 'incident', message: `Fallan los cobros ${i}` }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(await openIncidents()).toBe(1);
    expect(await withAdminDb((db) => db.platformBanner.count())).toBe(1);
    expect(await withAdminDb((db) => db.platformServiceStatus.count())).toBe(1);

    const ok = await publish({ status: 'ok' }).expect(200);
    expect(ok.body.banner).toBeNull();
    expect(await openIncidents()).toBe(0);
    const banners = await http().get('/admin/platform/banners').set(auth).expect(200);
    expect(banners.body.filter((b: { live: boolean }) => b.live)).toEqual([]);
  });

  it('las primeras lecturas a la vez no crean dos registros', async () => {
    await Promise.all(Array.from({ length: 6 }, () => adminStatus()));
    expect(await withAdminDb((db) => db.platformServiceStatus.count())).toBe(1);
  });

  it('no deja publicar sobre algo que otra persona ya ha cambiado', async () => {
    const first = (await publish({ status: 'incident', message: 'Fallan los cobros' }).expect(200))
      .body;
    // A da la incidencia por resuelta; B, con la pantalla de antes, manda su actualización.
    await publish({ status: 'ok', expectedUpdatedAt: first.updatedAt }).expect(200);
    const late = await publish({
      status: 'incident',
      message: 'Seguimos con el banco',
      expectedUpdatedAt: first.updatedAt,
    }).expect(409);
    expect(late.body.code).toBe('service_status_changed');
    expect(await openIncidents()).toBe(0);
    expect((await adminStatus()).status).toBe('ok');
  });

  it('la casilla del banner se recuerda solo durante la incidencia', async () => {
    const quiet = await publish({
      status: 'degraded',
      message: 'Informes lentos',
      showBanner: false,
    }).expect(200);
    expect(quiet.body.showBanner).toBe(false);
    const ok = await publish({ status: 'ok', showBanner: false }).expect(200);
    expect(ok.body.showBanner).toBe(true);
    // También con lo que quedó guardado antes de este arreglo.
    await withAdminDb((db) => db.platformServiceStatus.updateMany({ data: { showBanner: false } }));
    expect((await adminStatus()).showBanner).toBe(true);
  });

  it('el banner de la incidencia en curso no se borra desde Banners; al terminar, sí', async () => {
    const res = await publish({ status: 'incident', message: 'Fallan los cobros' }).expect(200);
    const id = res.body.banner.id as string;
    const refused = await http().delete(`/admin/platform/banners/${id}`).set(auth).expect(400);
    expect(refused.body.code).toBe('banner_managed_by_service_status');
    expect((await adminStatus()).banner.id).toBe(id);
    await publish({ status: 'ok' }).expect(200);
    await http().delete(`/admin/platform/banners/${id}`).set(auth).expect(204);
  });

  it('dice qué banner tapa al de la incidencia', async () => {
    await http()
      .post('/admin/platform/banners')
      .set(auth)
      .send({ message: 'Mantenimiento el domingo', level: 'critical' })
      .expect(201);
    await registerVerifiedUser(app, 'estshadow');
    const res = await publish({ status: 'degraded', message: 'Informes lentos' }).expect(200);
    expect(res.body.banner.shadowedBy).toMatchObject({
      message: 'Mantenimiento el domingo',
      dismissible: false,
    });
    expect(res.body.banner.shadowedBy.tenants).toBeGreaterThanOrEqual(1);
  });

  it('el negocio ve el inicio real y «resuelto»; la demo no ve nada', async () => {
    const owner = await registerVerifiedUser(app, 'estneg');
    const demo = await registerVerifiedUser(app, 'estdemo');
    await withAdminDb((db) =>
      db.tenant.update({ where: { id: demo.tenantId }, data: { tags: [DEMO_TENANT_TAG] } }),
    );
    const see = async (token: string) =>
      (await http().get('/support/service-status').set(bearer(token)).expect(200)).body;

    const first = (await publish({ status: 'degraded', message: 'Informes lentos' }).expect(200))
      .body;
    // Subir a incidencia no reinicia el «desde».
    const worse = (await publish({ status: 'incident', message: 'Informes caídos' }).expect(200))
      .body;
    expect(worse.since).toBe(first.since);
    expect(await see(owner.accessToken)).toMatchObject({ status: 'incident', resolvedAt: null });
    expect(await see(demo.accessToken)).toMatchObject({ status: 'ok', message: null });

    await publish({ status: 'ok' }).expect(200);
    const after = await see(owner.accessToken);
    expect(after.status).toBe('ok');
    expect(after.resolvedAt).toEqual(expect.any(String));
    expect((await see(demo.accessToken)).resolvedAt).toBeNull();

    // Pasado un tiempo deja de decirse.
    await withAdminDb((db) =>
      db.platformServiceIncident.updateMany({
        data: { resolvedAt: new Date(Date.now() - 48 * 3_600_000) },
      }),
    );
    expect((await see(owner.accessToken)).resolvedAt).toBeNull();
  });

  it('el historial se pide por páginas', async () => {
    const base = Date.now() - 100 * 86_400_000;
    await withAdminDb((db) =>
      db.platformServiceIncident.createMany({
        data: Array.from({ length: 25 }, (_, i) => ({
          status: 'degraded',
          message: `Incidencia ${i}`,
          startedAt: new Date(base + i * 86_400_000),
          resolvedAt: new Date(base + i * 86_400_000 + 3_600_000),
        })),
      }),
    );
    const status = await adminStatus();
    expect(status.incidents).toHaveLength(20);
    const older = await http()
      .get(`/admin/service-status/incidents?cursor=${status.incidentsNextCursor}`)
      .set(auth)
      .expect(200);
    expect(older.body.items.map((i: { message: string }) => i.message)).toEqual([
      'Incidencia 4',
      'Incidencia 3',
      'Incidencia 2',
      'Incidencia 1',
      'Incidencia 0',
    ]);
    expect(older.body.nextCursor).toBeNull();
  });
});
