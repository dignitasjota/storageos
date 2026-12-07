import { DEMO_TENANT_TAG } from '@storageos/shared';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { extractToken, waitForEmail } from './helpers/mailpit';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan, withAdminDb } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AddressInfo } from 'node:net';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

type BannerRow = {
  id: string;
  source: string;
  serviceIncidentId: string | null;
  level: string;
  message: string;
  dismissible: boolean;
  state: string;
  dismissedCount: number;
  stats: { seenUsers: number; seenTenants: number; clickedUsers: number; clicks: number };
};

/**
 * Mejoras de «Banners y avisos» (2026-12-07): el banner que sale solo desde
 * Estado del servicio (y se retira al volver a «todo funciona»), el aviso en
 * vivo a los paneles abiertos, las cifras de cada banner (vistos, cerrados y
 * clics, únicos por usuario) y «Lo verán N tenants» antes de guardar.
 */
describe('Comunicación: mejoras de banners (e2e)', () => {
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

  const publishStatus = (body: Record<string, unknown>) =>
    http().put('/admin/service-status').set(boss.auth).send(body);

  async function adminBanners(): Promise<BannerRow[]> {
    const res = await http().get('/admin/platform/banners').set(boss.auth).expect(200);
    return res.body as BannerRow[];
  }

  async function resetServiceStatus() {
    await withAdminDb(async (db) => {
      await db.platformBanner.deleteMany({});
      await db.platformServiceIncident.deleteMany({});
      await db.platformServiceStatus.deleteMany({});
    });
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    await resetServiceStatus();
    app = await createTestApp();
    boss = await adminLogin('cbmboss');
    support = await adminLogin('cbmsup', 'support');
  });

  afterEach(async () => {
    await resetServiceStatus();
  });

  afterAll(async () => {
    await app.close();
    await resetServiceStatus();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  it('una incidencia publicada sale como banner a todos, sube de nivel y se retira al volver a «todo funciona»', async () => {
    const owner = await registerVerifiedUser(app, 'cbminc');
    const ownerAuth = bearer(owner.accessToken);
    const gone = await registerVerifiedUser(app, 'cbmgone');
    const demo = await registerVerifiedUser(app, 'cbmdemo');
    const paused = await registerVerifiedUser(app, 'cbmsusp');
    await withAdminDb(async (db) => {
      await db.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
      await db.tenant.update({ where: { id: paused.tenantId }, data: { status: 'suspended' } });
      await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: [DEMO_TENANT_TAG] } });
    });

    // Funcionamiento degradado: aviso que se puede cerrar, con enlace a Soporte.
    await publishStatus({
      status: 'degraded',
      message: 'Los cobros con tarjeta van lentos',
    }).expect(200);
    let [banner] = await adminBanners();
    expect(banner).toMatchObject({
      source: 'service_status',
      level: 'warning',
      dismissible: true,
      state: 'live',
      message: 'Funcionamiento degradado: Los cobros con tarjeta van lentos',
    });
    const seen = await http().get('/platform-banner/list').set(ownerAuth).expect(200);
    expect(seen.body.items[0]).toMatchObject({ id: banner!.id, linkUrl: '/support' });
    // También los dados de baja (pueden entrar a consultar); la demo, no.
    const goneList = await http().get('/platform-banner/list').set(bearer(gone.accessToken));
    expect(goneList.body.items.map((b: { id: string }) => b.id)).toContain(banner!.id);
    const demoList = await http().get('/platform-banner/list').set(bearer(demo.accessToken));
    expect(demoList.body.items).toEqual([]);
    // Un negocio de baja o suspendido (solo lectura) puede verlo, pulsarlo y cerrarlo.
    for (const who of [gone, paused]) {
      const auth = bearer(who.accessToken);
      await http().post(`/platform-banner/${banner!.id}/seen`).set(auth).expect(204);
      await http().post(`/platform-banner/${banner!.id}/click`).set(auth).expect(204);
      await http().post(`/platform-banner/${banner!.id}/dismiss`).set(auth).expect(204);
      const after = await http().get('/platform-banner/list').set(auth).expect(200);
      expect(after.body.items.map((b: { id: string }) => b.id)).not.toContain(banner!.id);
    }

    // El panel admin no lo deja editar desde Banners: se cambia en Estado del servicio.
    await http()
      .put(`/admin/platform/banners/${banner!.id}`)
      .set(boss.auth)
      .send({ message: 'Otro texto' })
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('banner_managed_by_service_status'));

    // El usuario cierra el aviso; al pasar a incidencia vuelve como crítico (el mismo banner).
    await http().post(`/platform-banner/${banner!.id}/dismiss`).set(ownerAuth).expect(204);
    expect((await http().get('/platform-banner/list').set(ownerAuth)).body.items).toEqual([]);
    await publishStatus({ status: 'incident', message: 'Los cobros con tarjeta fallan' }).expect(
      200,
    );
    const rows = await adminBanners();
    expect(rows).toHaveLength(1);
    [banner] = rows;
    expect(banner).toMatchObject({
      level: 'critical',
      dismissible: false,
      message: 'Incidencia: Los cobros con tarjeta fallan',
    });
    expect((await http().get('/platform-banner').set(ownerAuth)).body.id).toBe(banner!.id);
    await http().post(`/platform-banner/${banner!.id}/dismiss`).set(ownerAuth).expect(400);

    // La pantalla de Estado del servicio enseña el banner con sus cifras.
    await http().post(`/platform-banner/${banner!.id}/seen`).set(ownerAuth).expect(204);
    const status = await http().get('/admin/service-status').set(boss.auth).expect(200);
    expect(status.body.showBanner).toBe(true);
    expect(status.body.banner).toMatchObject({
      id: banner!.id,
      level: 'critical',
      live: true,
      seenUsers: 1,
      seenTenants: 1,
    });
    expect(status.body.banner.reach).toBeGreaterThanOrEqual(2);

    // Volver a «todo funciona» lo retira (queda como terminado, con su historial).
    await publishStatus({ status: 'ok' }).expect(200);
    [banner] = await adminBanners();
    expect(banner).toMatchObject({ state: 'ended', source: 'service_status' });
    expect((await http().get('/platform-banner/list').set(ownerAuth)).body.items).toEqual([]);
    const after = await http().get('/admin/service-status').set(boss.auth).expect(200);
    expect(after.body.banner).toBeNull();
    expect(after.body.incidents[0].resolvedAt).not.toBeNull();
  });

  it('se puede publicar sin banner, añadirlo después y quitarlo sin cerrar la incidencia', async () => {
    const owner = await registerVerifiedUser(app, 'cbmnob');
    const ownerAuth = bearer(owner.accessToken);

    await publishStatus({ status: 'incident', message: 'Caída parcial', showBanner: false }).expect(
      200,
    );
    expect(await adminBanners()).toEqual([]);
    expect((await http().get('/platform-banner/list').set(ownerAuth)).body.items).toEqual([]);

    // Con la incidencia en curso se marca «avisar también con un banner».
    await publishStatus({ status: 'incident', message: 'Caída parcial', showBanner: true }).expect(
      200,
    );
    const [banner] = await adminBanners();
    expect(banner).toMatchObject({ state: 'live', level: 'critical' });

    // Y se quita sin dar la incidencia por resuelta.
    const off = await publishStatus({
      status: 'incident',
      message: 'Caída parcial',
      showBanner: false,
    }).expect(200);
    expect(off.body.showBanner).toBe(false);
    expect(off.body.incidents[0].resolvedAt).toBeNull();
    const [ended] = await adminBanners();
    expect(ended!.state).toBe('ended');
    expect((await http().get('/platform-banner/list').set(ownerAuth)).body.items).toEqual([]);

    // Solo un super admin lo publica (soporte lo consulta).
    await http().put('/admin/service-status').set(support.auth).send({ status: 'ok' }).expect(403);
  });

  it('los paneles abiertos se enteran al momento por el canal en vivo', async () => {
    const owner = await registerVerifiedUser(app, 'cbmlive');
    const { port } = app.getHttpServer().address() as AddressInfo;
    const abort = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/v1/realtime/stream`, {
      headers: bearer(owner.accessToken),
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // Espera a que el canal esté abierto (primer mensaje del servidor).
    while (!buffer.includes('conectado')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    // Da tiempo a que la suscripción a Redis quede hecha.
    await new Promise((r) => setTimeout(r, 300));

    await publishStatus({ status: 'degraded', message: 'Lentitud en los informes' }).expect(200);
    const deadline = Date.now() + 5000;
    while (!buffer.includes('platform_banner') && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((r) =>
          setTimeout(() => r({ value: undefined, done: true }), 1000),
        ),
      ]);
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
    }
    abort.abort();
    expect(buffer).toContain('"type":"platform_banner"');
  });

  it('cifras de cada banner: vistos, cerrados y clics, únicos por usuario y desde el último cambio', async () => {
    const owner = await registerVerifiedUser(app, 'cbmstats');
    const ownerAuth = bearer(owner.accessToken);
    const other = await registerVerifiedUser(app, 'cbmstats2');
    const otherAuth = bearer(other.accessToken);

    const created = await http()
      .post('/admin/platform/banners')
      .set(boss.auth)
      .send({ message: 'Nuevo informe de ocupación', linkUrl: '/analytics', linkLabel: 'Verlo' })
      .expect(201);
    const id = created.body.id as string;
    expect(created.body.stats).toEqual({
      seenUsers: 0,
      seenTenants: 0,
      clickedUsers: 0,
      clicks: 0,
    });

    // Verlo varias veces cuenta una; dos negocios, dos tenants.
    await http().post(`/platform-banner/${id}/seen`).set(ownerAuth).expect(204);
    await http().post(`/platform-banner/${id}/seen`).set(ownerAuth).expect(204);
    await http().post(`/platform-banner/${id}/seen`).set(otherAuth).expect(204);
    // Otro usuario del mismo negocio.
    const email = `cbm-mgr-${Date.now()}@e2e.local`;
    await http().post('/invitations').set(ownerAuth).send({ email, role: 'manager' }).expect(201);
    const mail = await waitForEmail(email, { subjectIncludes: 'invitado' });
    const accepted = await http()
      .post(`/invitations/token/${extractToken(mail.Text, '/invite')}/accept`)
      .send({ fullName: 'Gestor', password: 'Passw0rd!' })
      .expect(200);
    await http()
      .post(`/platform-banner/${id}/seen`)
      .set(bearer(accepted.body.accessToken))
      .expect(204);
    // Dos clics del mismo usuario y un cierre.
    await http().post(`/platform-banner/${id}/click`).set(ownerAuth).expect(204);
    await http().post(`/platform-banner/${id}/click`).set(ownerAuth).expect(204);
    await http().post(`/platform-banner/${id}/dismiss`).set(otherAuth).expect(204);

    let row = (await adminBanners()).find((b) => b.id === id)!;
    expect(row.stats).toEqual({ seenUsers: 3, seenTenants: 2, clickedUsers: 1, clicks: 2 });
    expect(row.dismissedCount).toBe(1);

    // Un banner que no le toca a ese tenant (otro plan) no cuenta su vista.
    const proOnly = await http()
      .post('/admin/platform/banners')
      .set(boss.auth)
      .send({ message: 'Solo para Pro', plans: ['pro'] })
      .expect(201);
    await http().post(`/platform-banner/${proOnly.body.id}/seen`).set(ownerAuth).expect(204);
    await http().post(`/platform-banner/${proOnly.body.id}/click`).set(ownerAuth).expect(204);
    row = (await adminBanners()).find((b) => b.id === proOnly.body.id)!;
    expect(row.stats.seenUsers).toBe(0);
    expect(row.stats.clickedUsers).toBe(0);
    await http()
      .post('/platform-banner/00000000-0000-4000-8000-000000000000/seen')
      .set(ownerAuth)
      .expect(404);

    // En una sesión de soporte no cuenta.
    const entered = await http()
      .post(`/admin/tenants/${other.tenantId}/impersonate`)
      .set(boss.auth)
      .send({ reason: 'Revisar el aviso del cliente', readOnly: true });
    expect(entered.status).toBeLessThan(300);
    await http()
      .post(`/platform-banner/${id}/click`)
      .set(bearer(entered.body.accessToken))
      .expect(204);
    row = (await adminBanners()).find((b) => b.id === id)!;
    expect(row.stats.clickedUsers).toBe(1);

    // Cambiar el texto empieza las cifras de nuevo; el primer clic tras el cambio cuenta uno.
    await http()
      .put(`/admin/platform/banners/${id}`)
      .set(boss.auth)
      .send({
        message: 'Nuevo informe de ocupación por local',
        linkUrl: '/analytics',
        linkLabel: 'Verlo',
      })
      .expect(200);
    row = (await adminBanners()).find((b) => b.id === id)!;
    expect(row.stats).toEqual({ seenUsers: 0, seenTenants: 0, clickedUsers: 0, clicks: 0 });
    await http().post(`/platform-banner/${id}/click`).set(ownerAuth).expect(204);
    row = (await adminBanners()).find((b) => b.id === id)!;
    expect(row.stats).toEqual({ seenUsers: 1, seenTenants: 1, clickedUsers: 1, clicks: 1 });
  });

  it('«Lo verán N tenants»: alcance de un público antes de guardar, por situación y sin la demo', async () => {
    const a = await registerVerifiedUser(app, 'cbmreacha');
    const b = await registerVerifiedUser(app, 'cbmreachb');
    const c = await registerVerifiedUser(app, 'cbmreachc');
    await setTenantPlan(a.slug, 'pro');
    await setTenantPlan(b.slug, 'pro');
    await setTenantPlan(c.slug, 'pro');
    await withAdminDb(async (db) => {
      await db.tenant.update({ where: { id: b.tenantId }, data: { status: 'cancelled' } });
      await db.tenant.update({ where: { id: c.tenantId }, data: { tags: [DEMO_TENANT_TAG] } });
    });

    // Pro sin situaciones: el de baja no entra por defecto, la demo se cuenta aparte.
    const def = await http()
      .post('/admin/platform/banners/reach')
      .set(boss.auth)
      .send({ plans: ['pro'], statuses: [] })
      .expect(200);
    expect(def.body.tenants).toBe(1);
    expect(def.body.users).toBe(1);
    expect(def.body.demoExcluded).toBe(1);
    const total = Object.values(def.body.byState as Record<string, number>).reduce(
      (n, v) => n + v,
      0,
    );
    expect(total).toBe(1);
    expect(def.body.byState.cancelled).toBe(0);

    // Marcar «Dados de baja» a propósito lo incluye.
    const withGone = await http()
      .post('/admin/platform/banners/reach')
      .set(support.auth)
      .send({ plans: ['pro'], statuses: ['cancelled'] })
      .expect(200);
    expect(withGone.body).toMatchObject({ tenants: 1, users: 1 });
    expect(withGone.body.byState.cancelled).toBe(1);

    await http()
      .post('/admin/platform/banners/reach')
      .set(boss.auth)
      .send({ plans: [], statuses: ['nope'] })
      .expect(400);
  });
});
