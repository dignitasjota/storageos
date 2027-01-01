import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('Cambios de estado del contrato a la vez (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({
    datasources: {
      db: {
        url:
          process.env.DATABASE_ADMIN_URL ??
          'postgresql://storageos:storageos@localhost:5432/storageos',
      },
    },
  });
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(name: string) {
    const owner = await registerVerifiedUser(app, name);
    await setTenantPlan(owner.slug, 'starter');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({ customerType: 'individual', firstName: 'Ana', lastName: 'Gil', country: 'ES' });
    const contract = await signedContractFor(app, owner.accessToken, {
      id: customer.body.id as string,
    });
    return { auth, customerId: customer.body.id as string, ...contract };
  }

  it('finalizar dos veces a la vez: una sola tiene efecto', async () => {
    const s = await setup('ctrend');
    const end = () => http().post(`/contracts/${s.contractId}/end`).set(s.auth).send({});

    const results = await Promise.all([end(), end()]);

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(
      await db.contractEvent.count({ where: { contractId: s.contractId, eventType: 'ended' } }),
    ).toBe(1);
  });

  it('firmar y cancelar a la vez deja el contrato y el trastero de acuerdo', async () => {
    const s = await setup('ctrsign');
    const unit = await db.unit.findUniqueOrThrow({ where: { id: s.unitId } });
    for (let i = 0; i < 5; i++) {
      const created = await http()
        .post('/units')
        .set(s.auth)
        .send({
          facilityId: s.facilityId,
          unitTypeId: unit.unitTypeId,
          code: `R${i}`,
          widthM: 2,
          depthM: 2,
          heightM: 2,
          basePriceMonthly: 50,
        });
      const draft = await http().post('/contracts').set(s.auth).send({
        customerId: s.customerId,
        unitId: created.body.id,
        startDate: '2026-01-01',
        priceMonthly: 50,
        depositAmount: 0,
      });
      const id = draft.body.id as string;

      await Promise.all([
        http().post(`/contracts/${id}/sign`).set(s.auth).send({}),
        http()
          .post(`/contracts/${id}/cancel`)
          .set(s.auth)
          .send({ reason: 'Prueba de concurrencia' }),
      ]);

      const contract = await db.contract.findUniqueOrThrow({ where: { id } });
      const after = await db.unit.findUniqueOrThrow({ where: { id: created.body.id as string } });
      expect([contract.status, after.status]).toEqual(
        contract.status === 'active' ? ['active', 'occupied'] : ['cancelled', 'available'],
      );
    }
  });
});
