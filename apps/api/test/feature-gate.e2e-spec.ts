import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

describe('Gating por plan en backend (@RequireFeature) (e2e)', () => {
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

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('bloquea una feature fuera del plan y la deja pasar tras subir de plan', async () => {
    // El registro crea el tenant en `starter`, que NO incluye `ai_assistant`.
    const owner = await registerVerifiedUser(app, 'featgate');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };

    const blocked = await request(app.getHttpServer()).get('/ai/conversations').set(auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('feature_not_in_plan');
    expect(blocked.body.details).toMatchObject({ requiredFeature: 'ai_assistant' });

    // `starter` SÍ incluye `automations` → pasa el gate (200).
    const allowedStarter = await request(app.getHttpServer()).get('/automations').set(auth);
    expect(allowedStarter.status).toBe(200);

    // Subimos a `pro` (incluye todas) → la IA ya entra.
    await setTenantPlan(owner.slug, 'pro');
    const allowed = await request(app.getHttpServer()).get('/ai/conversations').set(auth);
    expect(allowed.status).toBe(200);
  });

  it('sin control de accesos no se emite PIN, salvo con puertas activas; lo creado se cierra', async () => {
    const owner = await registerVerifiedUser(app, 'featpin');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const http = () => request(app.getHttpServer());
    const me = await http().get('/auth/me').set(auth);
    const tenantId = me.body.tenant.id as string;
    const sign = async (facilityId?: string) => {
      const res = await http()
        .post('/customers')
        .set(auth)
        .send({ customerType: 'individual', firstName: 'Ana', lastName: 'Gil', country: 'ES' });
      const contract = await signedContractFor(
        app,
        owner.accessToken,
        { id: res.body.id as string },
        facilityId,
      );
      return { customerId: res.body.id as string, ...contract };
    };
    // El código se emite al firmar, en segundo plano.
    const codes = async (ms: number) => {
      const until = Date.now() + ms;
      let n = 0;
      do {
        await new Promise((r) => setTimeout(r, 100));
        n = await db.accessCredential.count({ where: { tenantId } });
      } while (n === 0 && Date.now() < until);
      return n;
    };

    await setTenantPlan(owner.slug, 'free');
    const first = await sign();
    expect(await codes(2_000)).toBe(0);

    // Con una puerta activa que ya tenía, sigue emitiendo.
    await db.accessDevice.create({
      data: {
        tenantId,
        facilityId: first.facilityId,
        name: 'Puerta',
        hardwareId: `featpin-${Date.now()}`,
        apiKeyHash: 'x',
        type: 'door',
      },
    });
    await sign(first.facilityId);
    expect(await codes(15_000)).toBeGreaterThan(0);
    const credential = await db.accessCredential.findFirstOrThrow({ where: { tenantId } });

    await http().get('/access/credentials').set(auth).expect(200);
    await http().post(`/access/credentials/${credential.id}/revoke`).set(auth).send({}).expect(200);
    await http()
      .post('/access/credentials')
      .set(auth)
      .send({ customerId: first.customerId, method: 'pin', allFacilities: true })
      .expect(403);
  });
});
