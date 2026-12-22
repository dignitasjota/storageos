import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { rolloutBucket } from '../src/modules/access/gateway/gateway-releases.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { AdminGatewayDto, GatewayReleaseDto, GatewayStatusResultDto } from '@storageos/shared';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!;

/** Versiones por tandas, parada automática y modo rescate. */
describe('Gateway: despliegue por tandas y modo rescate (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const created: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwdespliegue');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    superadmin = { Authorization: `Bearer ${login.body.accessToken as string}` };
  });

  afterAll(async () => {
    await db.gatewayRelease.deleteMany({ where: { version: { in: created } } });
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  async function gatewayFor(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'starter');
    const me = await http()
      .get('/auth/me')
      .set({ Authorization: `Bearer ${owner.accessToken}` });
    const tenantId = me.body.tenant.id as string;
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const base = `/admin/tenants/${tenantId}/gateways`;
    const gw = await http()
      .post(base)
      .set(superadmin)
      .send({ facilityId, name: 'Despliegue' })
      .expect(201);
    const gateway = new FakeGateway(app);
    await gateway.enrol(gw.body.code as string);
    const status = async (extra: object = {}) =>
      (
        await gateway
          .post('status', { version: '1.0.0', arch: 'arm64', controllers: [], ...extra })
          .expect(200)
      ).body as GatewayStatusResultDto;
    return { tenantId, base, gateway, status };
  }

  /** Una versión ya subida y comprobada, sin pasar por el almacén. */
  async function release(version: string) {
    created.push(version);
    return db.gatewayRelease.create({
      data: {
        version,
        uploadedAt: new Date(),
        files: {
          create: [
            {
              arch: 'arm64',
              storageKey: `test/${version}`,
              sha256: 'a'.repeat(64),
              size: 10,
              signature: 'f'.repeat(60),
            },
          ],
        },
      },
    });
  }

  const publish = (id: string, body: object) =>
    http().post(`/admin/gateway-releases/${id}/publish`).set(superadmin).send(body);
  const detail = async (id: string) =>
    (
      (await http().get('/admin/gateway-releases').set(superadmin).expect(200))
        .body as GatewayReleaseDto[]
    ).find((r) => r.id === id)!;

  it('ofrece la versión solo a la parte que le toca y deja subir el porcentaje', async () => {
    const g = await gatewayFor('gwd-tandas');
    // Una versión en la que este gateway cae en medio del reparto.
    let version = '';
    for (let n = 0; n < 500 && !version; n++) {
      const v = `61.${Date.now() % 100000}.${n}`;
      const b = rolloutBucket(g.gateway.id, v);
      if (b >= 10 && b <= 89) version = v;
    }
    expect(version).not.toBe('');
    const bucket = rolloutBucket(g.gateway.id, version);
    const r = await release(version);

    const published = await publish(r.id, { channel: 'stable', rolloutPercent: bucket }).expect(
      201,
    );
    expect(published.body).toMatchObject({ rolloutPercent: bucket, paused: false });
    // Con un porcentaje igual al número del gateway, no le toca.
    expect((await g.status()).update).toBeNull();
    let dto = await detail(r.id);
    expect(dto.audience).toBe(1);
    expect(dto.eligible).toBe(0);

    // Subir el porcentaje a mano: ahora sí.
    const up = await http()
      .post(`/admin/gateway-releases/${r.id}/rollout`)
      .set(superadmin)
      .send({ percent: bucket + 1 })
      .expect(200);
    expect(up.body.rolloutPercent).toBe(bucket + 1);
    expect((await g.status()).update).toMatchObject({ version });
    dto = await detail(r.id);
    expect(dto.eligible).toBe(1);

    // Porcentajes no válidos.
    await http()
      .post(`/admin/gateway-releases/${r.id}/rollout`)
      .set(superadmin)
      .send({ percent: 0 })
      .expect(400);
    await http()
      .post(`/admin/gateway-releases/${r.id}/rollout`)
      .set(superadmin)
      .send({ percent: 101 })
      .expect(400);
    // Se retira para no ofrecerla en las demás pruebas.
    await publish(r.id, { channel: null }).expect(201);
  });

  it('se para sola cuando un gateway vuelve atrás, avisa y se reanuda a mano', async () => {
    const g = await gatewayFor('gwd-parada');
    const version = `62.${Date.now() % 100000}.0`;
    const r = await release(version);
    await publish(r.id, { channel: 'stable' }).expect(201);
    expect((await g.status()).update).toMatchObject({ version });

    // Vuelve atrás con esa versión.
    const at = new Date().toISOString();
    await g.status({ update: { version, ok: false, error: 'no conectó', at } });
    const paused = await detail(r.id);
    expect(paused.paused).toBe(true);
    expect(paused.pausedReason).toContain(version);
    const notices = await db.superAdminNotification.findMany({
      where: { type: 'gateway.release_paused', title: { contains: version } },
    });
    expect(notices).toHaveLength(1);

    // Parada: no se ofrece a nadie más (otro gateway que no la lleva).
    const other = await gatewayFor('gwd-parada2');
    expect((await other.status()).update?.version).not.toBe(version);

    // Reanudar a mano.
    const resumed = await http()
      .post(`/admin/gateway-releases/${r.id}/resume`)
      .set(superadmin)
      .expect(200);
    expect(resumed.body).toMatchObject({ paused: false, pausedReason: null });
    expect((await other.status()).update).toMatchObject({ version });
    // El fallo de antes no vuelve a pararla solo.
    await other.status({ update: { version: '0.9.0', ok: true, at } });
    expect((await detail(r.id)).paused).toBe(false);

    // Y se puede parar a mano.
    const manual = await http()
      .post(`/admin/gateway-releases/${r.id}/pause`)
      .set(superadmin)
      .expect(200);
    expect(manual.body).toMatchObject({ paused: true, pausedReason: 'Parada a mano' });
  });

  it('solo el superadmin cambia el despliegue', async () => {
    const r = await release(`63.${Date.now() % 100000}.0`);
    await http().post(`/admin/gateway-releases/${r.id}/rollout`).send({ percent: 10 }).expect(401);
    await http().post(`/admin/gateway-releases/${r.id}/pause`).expect(401);
  });

  it('modo rescate: se ve en la ficha, avisa una vez al día y se limpia', async () => {
    const g = await gatewayFor('gwd-rescate');
    const list = async () =>
      ((await http().get(`${g.base}`).set(superadmin).expect(200)).body as AdminGatewayDto[])[0]!;
    expect((await list()).rescueActive).toBe(false);

    await g.status({ rescueActive: true });
    expect((await list()).rescueActive).toBe(true);
    const find = () =>
      db.superAdminNotification.findMany({
        where: { type: 'gateway.rescue_active', link: { contains: g.tenantId } },
      });
    expect(await find()).toHaveLength(1);
    // Otro estado el mismo día: no avisa otra vez.
    await g.status({ rescueActive: true });
    expect(await find()).toHaveLength(1);
    // Han pasado más de 24 h: avisa de nuevo.
    await db.gateway.update({
      where: { id: g.gateway.id },
      data: { rescueNotifiedAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    await g.status({ rescueActive: true });
    expect(await find()).toHaveLength(2);

    // Vuelve la conexión: el instalador lo cierra y lo dice.
    await g.status({ rescueActive: false });
    expect((await list()).rescueActive).toBe(false);
    await g.status();
    expect((await list()).rescueActive).toBe(false);
  });
});
