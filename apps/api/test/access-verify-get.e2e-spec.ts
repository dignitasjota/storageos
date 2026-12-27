import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * `GET /access/verify` — variante para lectores comerciales que integran por
 * "URL con placeholders" (Akuvox modo servidor de terceros, escáneres QR/
 * Wiegand→HTTP). Mismos datos que el POST pero por query; API key por header o
 * `?key=`.
 */
describe('GET /access/verify (adaptador para lectores por URL) (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('valida un PIN por GET con la key en query; PIN erróneo deniega; sin key 401', async () => {
    const owner = await registerVerifiedUser(app, 'verifyget');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local GET', country: 'ES' });
    const device = await request(app.getHttpServer()).post('/access/devices').set(auth).send({
      facilityId: facility.body.id,
      type: 'gate',
      name: 'Cancela',
      hardwareId: 'get-dev-1',
    });
    const apiKey = device.body.revealedApiKey as string;
    const customerId = await createCustomer(app, owner.accessToken);
    await request(app.getHttpServer())
      .post('/access/credentials')
      .set(auth)
      .send({ allFacilities: true, customerId, method: 'pin', pin: '481902', allowedHours: {} })
      .expect(201);

    // PIN correcto (key por query, method inferido de ?pin=).
    const ok = await request(app.getHttpServer())
      .get('/access/verify')
      .query({ key: apiKey, device: 'get-dev-1', pin: '481902' });
    expect(ok.status).toBe(200);
    expect(ok.body.allowed).toBe(true);

    // PIN incorrecto → denegado.
    const bad = await request(app.getHttpServer())
      .get('/access/verify')
      .query({ key: apiKey, device: 'get-dev-1', pin: '000000' });
    expect(bad.status).toBe(200);
    expect(bad.body.allowed).toBe(false);

    // Sin API key → 401.
    const noKey = await request(app.getHttpServer())
      .get('/access/verify')
      .query({ device: 'get-dev-1', pin: '481902' });
    expect(noKey.status).toBe(401);

    // La key también se acepta por header X-Device-Key.
    const viaHeader = await request(app.getHttpServer())
      .get('/access/verify')
      .set('X-Device-Key', apiKey)
      .query({ device: 'get-dev-1', pin: '481902' });
    expect(viaHeader.body.allowed).toBe(true);
  });

  it('abre aunque otros muchos negocios usen el mismo identificador de lector', async () => {
    const hardwareId = `homonym-${Date.now().toString(36)}`;
    // Van antes que el lector bueno: es el orden en el que Postgres los devuelve.
    await seedHomonymDevices(hardwareId, 25);

    const owner = await registerVerifiedUser(app, 'homonym');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const facility = await request(app.getHttpServer())
      .post('/facilities')
      .set(auth)
      .send({ name: 'Local homónimo', country: 'ES' });
    const device = await request(app.getHttpServer())
      .post('/access/devices')
      .set(auth)
      .send({ facilityId: facility.body.id, type: 'gate', name: 'Cancela', hardwareId })
      .expect(201);
    const customerId = await createCustomer(app, owner.accessToken);
    await request(app.getHttpServer())
      .post('/access/credentials')
      .set(auth)
      .send({ allFacilities: true, customerId, method: 'pin', pin: '730195', allowedHours: {} })
      .expect(201);
    const open = (key: string) =>
      request(app.getHttpServer())
        .get('/access/verify')
        .query({ key, device: hardwareId, pin: '730195' });

    const ok = await open(device.body.revealedApiKey as string);
    expect(ok.status).toBe(200);
    expect(ok.body.allowed).toBe(true);
    expect((await open('clave-que-no-es-de-nadie')).status).toBe(401);

    // Un lector sin la vista previa de su clave guardada sigue entrando.
    const admin = new PrismaClient({
      datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } },
    });
    await admin.accessDevice.update({
      where: { id: device.body.id as string },
      data: { apiKeyPreview: null },
    });
    await admin.$disconnect();
    expect((await open(device.body.revealedApiKey as string)).body.allowed).toBe(true);
  });
});

async function seedHomonymDevices(hardwareId: string, count: number): Promise<void> {
  const admin = new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } },
  });
  const apiKeyHash = await argonHash('clave-de-otro-negocio');
  for (let i = 0; i < count; i += 1) {
    const tenant = await admin.tenant.create({
      data: { name: `Homónimo ${i}`, slug: `test-hom-${hardwareId}-${i}` },
    });
    const facility = await admin.facility.create({
      data: { tenantId: tenant.id, name: 'Local', country: 'ES' },
    });
    await admin.accessDevice.create({
      data: {
        tenantId: tenant.id,
        facilityId: facility.id,
        type: 'gate',
        name: 'Cancela',
        hardwareId,
        apiKeyHash,
        apiKeyPreview: 'clave-de',
      },
    });
  }
  await admin.$disconnect();
}
