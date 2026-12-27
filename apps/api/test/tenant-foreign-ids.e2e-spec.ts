import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Un identificador de otro negocio no se puede guardar en el propio. */
describe('Identificadores de otro tenant (e2e)', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function business(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'pro');
    const facility = await createFacilityWithUnits(app, owner.accessToken, {
      facilityName: `Local ${name}`,
      typeName: `Tipo ${name}`,
      unitsCount: 1,
    });
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    return { slug: owner.slug, auth, facilityId: facility.facilityId };
  }

  it('el local de otro negocio no entra en el contacto, la serie ni la cámara', async () => {
    const mine = await business('ids-a');
    const other = await business('ids-b');
    const email = `ids-${Date.now()}@e2e.local`;

    await http()
      .post(`/public/move-in/book/${mine.slug}/lead`)
      .send({ email, facilityId: other.facilityId })
      .expect(201);
    const lead = await app.get(PrismaAdminService).lead.findFirstOrThrow({ where: { email } });
    expect(lead.preferredFacilityId).toBeNull();

    const series = await http()
      .post('/invoice-series')
      .set(mine.auth)
      .send({ code: 'AJ', name: 'Ajena', prefix: 'AJ', facilityId: other.facilityId });
    expect(series.status).toBe(404);
    expect(series.body.code).toBe('facility_not_found');

    const camera = await http()
      .post('/cameras/devices')
      .set(mine.auth)
      .send({ facilityId: mine.facilityId, name: 'Puerta' });
    expect(camera.status).toBe(201);
    const moved = await http()
      .patch(`/cameras/devices/${camera.body.id as string}`)
      .set(mine.auth)
      .send({ facilityId: other.facilityId });
    expect(moved.status).toBe(404);
    expect(moved.body.code).toBe('facility_not_found');
  });
});
