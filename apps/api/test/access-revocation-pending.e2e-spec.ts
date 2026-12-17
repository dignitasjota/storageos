import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessCredentialsService } from '../src/modules/access/access-credentials.service';
import { StubSyncProvider } from '../src/modules/access/providers/stub-sync.provider';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ?? 'postgresql://storageos:storageos@localhost:5432/storageos';

/**
 * Si el terminal no responde al quitar el acceso de quien deja un trastero, el
 * trastero no se vuelve a alquilar hasta que se quita (el terminal valida sin
 * conexión). El repaso lo reintenta; también se puede reintentar o marcar como
 * quitado a mano. La reserva online lo salta y coge otro trastero libre.
 */
describe('Bloqueo del realquiler con la revocación pendiente (e2e)', () => {
  let app: INestApplication;
  let adminClient: PrismaClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    adminClient = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await adminClient.$disconnect();
    await cleanupTestTenants();
  });

  const eventually = async (check: () => Promise<boolean>, ms = 5000): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return check();
  };

  it('bloquea, la reserva online lo salta, el repaso lo reintenta y se puede marcar a mano', async () => {
    const owner = await registerVerifiedUser(app, 'realquiler');
    await setTenantPlan(owner.slug, 'starter');
    await ensureDefaultSeries(app, owner.accessToken);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const server = app.getHttpServer();
    const { facilityId, unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 2,
    });
    const [unitA, unitB] = unitIds as [string, string];

    // Cerradura del trastero A (Patrón B) y puerta del local.
    const lock = await request(server).post('/access/devices').set(auth).send({
      facilityId,
      unitId: unitA,
      type: 'unit_lock',
      name: 'Cerradura A',
      hardwareId: 'lock-a-001',
      provider: 'stub',
    });
    expect(lock.status).toBe(201);
    const lockId = lock.body.id as string;
    const door = await request(server).post('/access/devices').set(auth).send({
      facilityId,
      type: 'door',
      name: 'Puerta del local',
      hardwareId: 'door-001',
      provider: 'stub',
    });
    expect(door.status).toBe(201);

    const newCustomer = async (firstName: string): Promise<string> => {
      const c = await request(server)
        .post('/customers')
        .set(auth)
        .send({ customerType: 'individual', firstName, lastName: 'Prueba', country: 'ES' });
      expect(c.status).toBe(201);
      return c.body.id as string;
    };
    const contractFor = (customerId: string, unitId: string) =>
      request(server).post('/contracts').set(auth).send({
        customerId,
        unitId,
        startDate: madridToday(),
        priceMonthly: 50,
        depositAmount: 0,
        billingCycle: 'monthly',
        cancellationNoticeDays: 30,
      });

    // Las revocaciones van en segundo plano y una a una: han terminado cuando todos
    // los accesos constan revocados, la puerta (que responde) ya no los tiene y la
    // cerradura (sin conexión) ha dejado constancia del fallo.
    const settled = (customerId: string) =>
      eventually(async () => {
        const creds = await adminClient.accessCredential.findMany({
          where: { customerId },
          include: { syncEntries: true },
        });
        return (
          creds.length > 0 &&
          creds.every(
            (c) =>
              c.status === 'revoked' &&
              c.syncEntries.every((e) => e.deviceId === lockId && e.lastError),
          )
        );
      });

    // Ana alquila el A y tiene su PIN en la cerradura y en la puerta.
    const ana = await newCustomer('Ana');
    const c1 = await contractFor(ana, unitA);
    expect(c1.status).toBe(201);
    await request(server).post(`/contracts/${c1.body.id}/sign`).set(auth).send({}).expect(200);
    const cred = await request(server)
      .post('/access/credentials')
      .set(auth)
      .send({
        customerId: ana,
        method: 'pin',
        allowedFacilityIds: [facilityId],
        allowedUnitIds: [unitA],
      });
    expect(cred.status).toBe(201);
    const credId = cred.body.id as string;
    const stub = app.get(StubSyncProvider);
    expect(stub.stateOf(lockId, credId)).toBe('active');

    // La cerradura se queda sin conexión y Ana se va: su acceso no se puede quitar de ella.
    stub.setOffline(lockId, true);
    await request(server).post(`/contracts/${c1.body.id}/end`).set(auth).expect(200);
    expect(
      await eventually(async () => {
        const row = await adminClient.accessCredential.findUnique({ where: { id: credId } });
        return row?.status === 'revoked';
      }),
    ).toBe(true);
    expect(stub.stateOf(lockId, credId)).toBe('active');

    expect(await settled(ana)).toBe(true);
    const pending = await request(server)
      .get(`/access/pending-revocations?unitId=${unitA}`)
      .set(auth);
    expect(pending.status).toBe(200);
    // El PIN que se emite al firmar y el creado aquí: los dos siguen en la cerradura.
    const items = pending.body as {
      syncId: string;
      credentialId: string;
      unitId: string;
      deviceName: string;
    }[];
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items.every((p) => p.unitId === unitA && p.deviceName === 'Cerradura A')).toBe(true);
    const mine = items.find((p) => p.credentialId === credId);
    expect(mine).toBeDefined();
    const syncId = mine!.syncId;

    // Otro inquilino no puede alquilar el A; el B (sin pendientes) sí.
    const luis = await newCustomer('Luis');
    const blocked = await contractFor(luis, unitA);
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('unit_access_revocation_pending');
    expect(blocked.body.message).toContain('Cerradura A');

    // La reserva online salta el A y coge el B.
    const avail = await request(server).get(`/public/move-in/book/${owner.slug}/availability`);
    const facility = avail.body.facilities[0];
    const booking = await request(server)
      .post(`/public/move-in/book/${owner.slug}`)
      .send({
        facilityId: facility.id,
        unitTypeId: facility.unitTypes[0].id,
        startDate: madridToday(),
        customer: {
          phone: '600000000',
          documentNumber: '12345678Z',
          firstName: 'Eva',
          lastName: 'Web',
          email: `realquiler-${Date.now()}@e2e.local`,
        },
      });
    expect(booking.status).toBe(201);
    expect((await adminClient.unit.findUnique({ where: { id: unitB } }))!.status).toBe('reserved');
    expect((await adminClient.unit.findUnique({ where: { id: unitA } }))!.status).toBe('available');

    // Reintentar con el terminal aún sin conexión: sigue pendiente.
    const retryOffline = await request(server)
      .post(`/access/pending-revocations/${syncId}/retry`)
      .set(auth);
    expect(retryOffline.status).toBe(200);
    expect(retryOffline.body.removed).toBe(false);

    // Vuelve la conexión: el repaso lo quita y el A ya se puede alquilar.
    stub.setOffline(lockId, false);
    const sweep = await app.get(AccessCredentialsService).sweep();
    expect(sweep.retried).toBeGreaterThanOrEqual(1);
    expect(stub.stateOf(lockId, credId)).toBeUndefined();
    const free = await request(server).get(`/access/pending-revocations?unitId=${unitA}`).set(auth);
    expect(free.body).toHaveLength(0);
    const ok = await contractFor(luis, unitA);
    expect(ok.status).toBe(201);
    await request(server).post(`/contracts/${ok.body.id}/sign`).set(auth).send({}).expect(200);

    // Luis se va y la cerradura vuelve a fallar: se marca como quitado a mano.
    const luisCred = await request(server)
      .post('/access/credentials')
      .set(auth)
      .send({
        customerId: luis,
        method: 'pin',
        allowedFacilityIds: [facilityId],
        allowedUnitIds: [unitA],
      });
    expect(luisCred.status).toBe(201);
    stub.setOffline(lockId, true);
    await request(server).post(`/contracts/${ok.body.id}/end`).set(auth).expect(200);
    const again = await eventually(async () => {
      const r = await request(server).get(`/access/pending-revocations?unitId=${unitA}`).set(auth);
      return (
        Array.isArray(r.body) &&
        (r.body as { credentialId: string }[]).some((p) => p.credentialId === luisCred.body.id)
      );
    });
    expect(again).toBe(true);
    expect(await settled(luis)).toBe(true);
    const second = (
      await request(server).get(`/access/pending-revocations?unitId=${unitA}`).set(auth)
    ).body as { syncId: string; credentialId: string }[];
    const shortReason = await request(server)
      .post(`/access/pending-revocations/${second[0]!.syncId}/resolve`)
      .set(auth)
      .send({ reason: 'x' });
    expect(shortReason.status).toBe(400);
    for (const p of second) {
      const resolved = await request(server)
        .post(`/access/pending-revocations/${p.syncId}/resolve`)
        .set(auth)
        .send({ reason: 'Borrado a mano en la cerradura' });
      expect(resolved.status).toBe(204);
    }
    const after = await request(server)
      .get(`/access/pending-revocations?unitId=${unitA}`)
      .set(auth);
    expect(after.body).toHaveLength(0);
    const audit = await adminClient.auditLog.findFirst({
      where: { action: 'access.revocation_marked_removed', entityId: luisCred.body.id as string },
    });
    expect(audit).not.toBeNull();
    // Ya no está pendiente: marcarlo otra vez es 404.
    const twice = await request(server)
      .post(`/access/pending-revocations/${second[0]!.syncId}/resolve`)
      .set(auth)
      .send({ reason: 'Borrado a mano en la cerradura' });
    expect(twice.status).toBe(404);
    // Y el A se puede volver a alquilar.
    const third = await contractFor(await newCustomer('Marta'), unitA);
    expect(third.status).toBe(201);
  });
});
