import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AccessIntegrationsService } from '../src/modules/access/access-integrations.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

describe('Accesos del personal ligados a su usuario (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  it('al desactivar al usuario se retira su acceso, y no el de los demás', async () => {
    const owner = await registerVerifiedUser(app, 'staffaccess');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const employee = await admin.user.create({
      data: {
        tenantId: tenant.id,
        email: `empleado-${Date.now()}@e2e.local`,
        fullName: 'Empleado',
        role: 'staff',
        passwordHash: 'x',
        emailVerifiedAt: new Date(),
      },
    });
    const create = (body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post('/access/temporary')
        .set(auth)
        .send({
          holderKind: 'staff',
          method: 'pin',
          allowedFacilityIds: [facilityId],
          allowedHours: { windows: [] },
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          ...body,
        });
    const own = await create({ holderName: 'Empleado', userId: employee.id }).expect(201);
    const other = await create({ holderName: 'Limpieza' }).expect(201);
    await create({
      holderName: 'Nadie',
      userId: '00000000-0000-4000-8000-000000000000',
    }).expect(400);

    await request(app.getHttpServer())
      .delete(`/users/${employee.id}`)
      .set(auth)
      .expect((r) => expect([200, 204]).toContain(r.status));
    // El oyente es asíncrono; el repaso lo cubriría igualmente.
    await app.get(AccessIntegrationsService).revokeForInactiveUsers(tenant.id);

    const status = async (id: string) =>
      (await admin.accessCredential.findUniqueOrThrow({ where: { id } })).status;
    expect(await status(own.body.id as string)).toBe('revoked');
    expect(await status(other.body.id as string)).toBe('active');
  });
});
