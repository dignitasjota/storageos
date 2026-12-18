import { createHash } from 'node:crypto';

import { PrismaClient } from '@storageos/database';
import { gatewayReleaseMessage, type GatewayStatusResultDto } from '@storageos/shared';
import request from 'supertest';

import { GatewayWatchService } from '../src/modules/access/gateway/gateway-watch.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { FakeGateway } from './helpers/fake-gateway';
import { RELEASE_TOKEN, signRelease } from './helpers/gateway-release-key';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL = process.env.DATABASE_ADMIN_URL!;

/**
 * Versiones del gateway: la CI las sube firmadas, el super admin las publica y cada
 * gateway recibe la de su grupo, la descarga y avisa si vuelve atrás.
 */
describe('Versiones del gateway (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let superadmin: { Authorization: string };
  const http = () => request(app.getHttpServer());
  const ci = { Authorization: `Bearer ${RELEASE_TOKEN}` };
  // Versión distinta en cada ejecución: la tabla de versiones es global.
  const version = `9.${Date.now() % 100000}.0`;
  const binary = Buffer.from(`binario de prueba ${version}`);
  const sha256 = createHash('sha256').update(binary).digest('hex');

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    const sa = await seedSuperAdmin('gwreleases');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password });
    superadmin = { Authorization: `Bearer ${login.body.accessToken as string}` };
  });

  afterAll(async () => {
    await db.gatewayRelease.deleteMany({ where: { version } });
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  it('subir, publicar, ofrecer, descargar, volver atrás y avisar', async () => {
    // --- La CI sube la versión ---
    const file = { arch: 'arm64', sha256, size: binary.length };
    const signature = signRelease(gatewayReleaseMessage(version, 'arm64', sha256));
    await http()
      .post('/gateway-releases')
      .send({ version, files: [{ ...file, signature }] })
      .expect(401);
    const bad = await http()
      .post('/gateway-releases')
      .set(ci)
      .send({ version, files: [{ ...file, signature: signRelease('otra cosa') }] });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_signature');

    const created = await http()
      .post('/gateway-releases')
      .set(ci)
      .send({ version, notes: 'Arreglos', files: [{ ...file, signature }] })
      .expect(201);
    const id = created.body.id as string;
    // Sin subir el binario no se completa.
    const early = await http().post(`/gateway-releases/${id}/complete`).set(ci);
    expect(early.body.code).toBe('file_mismatch');
    const upload = await fetch(created.body.uploads[0].url as string, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: binary,
    });
    expect(upload.status).toBe(200);
    await http().post(`/gateway-releases/${id}/complete`).set(ci).expect(200);
    const again = await http()
      .post('/gateway-releases')
      .set(ci)
      .send({ version, files: [{ ...file, signature }] });
    expect(again.body.code).toBe('release_exists');

    // --- Un gateway en un centro ---
    const owner = await registerVerifiedUser(app, 'gwrel');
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
      .send({ facilityId, name: 'Centro' })
      .expect(201);
    const gateway = new FakeGateway(app);
    await gateway.enrol(gw.body.code as string);
    const status = async (extra: object = {}) =>
      (
        await gateway
          .post('status', { version: '1.0.0', arch: 'arm64', controllers: [], ...extra })
          .expect(200)
      ).body as GatewayStatusResultDto;

    // Sin publicar, nada.
    expect((await status()).update).toBeNull();
    const list = await http().get('/admin/gateway-releases').set(superadmin).expect(200);
    expect(list.body.find((r: { id: string }) => r.id === id)).toMatchObject({
      channel: null,
      files: [{ arch: 'arm64', sha256 }],
    });

    // Publicada para pruebas: solo la ve un gateway del grupo de pruebas.
    await http()
      .post(`/admin/gateway-releases/${id}/publish`)
      .set(superadmin)
      .send({ channel: 'testing' })
      .expect(201);
    expect((await status()).update).toBeNull();
    await http()
      .patch(`${base}/${gateway.id}`)
      .set(superadmin)
      .send({ updateChannel: 'testing' })
      .expect(200);
    expect((await status()).update).toMatchObject({
      version,
      sha256,
      size: binary.length,
      signature,
    });

    // La descarga firmada da el mismo binario.
    const got = await gateway
      .get(`releases/${version}/arm64`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(Buffer.compare(got.body as Buffer, binary)).toBe(0);

    // La instalación pública solo ve las estables.
    await http().get('/public/gateway-releases/latest/arm64').expect(404);

    // Vuelve atrás: no se le vuelve a ofrecer y el super admin lo sabe.
    const failed = {
      version,
      ok: false,
      error: 'no conectó en 3 minutos',
      at: new Date().toISOString(),
    };
    expect((await status({ update: failed })).update).toBeNull();
    await status({ update: failed }); // lo repite hasta que contestamos: un solo aviso
    const row = await db.gateway.findUniqueOrThrow({ where: { id: gateway.id } });
    expect(row.failedVersions).toContain(version);
    expect(row.lastUpdate).toMatchObject({ version, ok: false });
    const notices = await db.superAdminNotification.count({
      where: {
        type: 'gateway.update_failed',
        title: { contains: 'Centro' },
        createdAt: { gte: new Date(Date.now() - 60_000) },
      },
    });
    expect(notices).toBe(1);

    // Para todos: la instalación la encuentra.
    await http()
      .post(`/admin/gateway-releases/${id}/publish`)
      .set(superadmin)
      .send({ channel: 'stable' })
      .expect(201);
    const latest = await http().get('/public/gateway-releases/latest/arm64').expect(200);
    expect(latest.body).toMatchObject({ version, sha256 });

    // «Volver a ofrecer»: olvida la que falló y se la ofrece otra vez.
    await http()
      .patch(`${base}/${gateway.id}`)
      .set(superadmin)
      .send({ retryFailedUpdates: true })
      .expect(200);
    expect((await status()).update).toMatchObject({ version });

    // --- Se cae: un aviso al negocio y al super admin, y otro al volver ---
    await db.gateway.update({
      where: { id: gateway.id },
      data: { lastSeenAt: new Date(Date.now() - 20 * 60_000) },
    });
    const watch = app.get(GatewayWatchService);
    expect(await watch.checkOffline()).toBeGreaterThanOrEqual(1);
    expect(await watch.checkOffline()).toBe(0);
    const tenantNotice = await db.notification.findFirst({
      where: { tenantId, type: 'access.gateway_offline' },
    });
    expect(tenantNotice?.title).toContain('Centro');
    await status();
    expect(await db.notification.count({ where: { tenantId, type: 'access.gateway_back' } })).toBe(
      1,
    );
  });
});
