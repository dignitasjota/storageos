import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday } from './helpers/madrid-date';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

function isoDate(daysFromNow: number): string {
  return madridToday(daysFromNow);
}

describe('Insights: churn risk + pricing suggestions (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('tenant vacío: churn risk con todo a cero', async () => {
    const owner = await registerVerifiedUser(app, 'ins-empty');
    const res = await request(app.getHttpServer())
      .get('/analytics/churn-risk')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ high: 0, medium: 0, low: 0, total: 0, atStakeMonthly: 0 });
    expect(res.body.items).toEqual([]);
  });

  it('contrato que vence pronto sin renovación ni método de pago → riesgo medio con factores', async () => {
    const owner = await registerVerifiedUser(app, 'ins-churn');
    const { unitIds, unitTypeId } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    void unitTypeId;
    const customerId = await createCustomer(app, owner.accessToken);

    const create = await request(app.getHttpServer())
      .post('/contracts')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerId,
        unitId: unitIds[0]!,
        startDate: isoDate(-10),
        endDate: isoDate(20),
        priceMonthly: 100,
        autoRenew: false,
      });
    expect(create.status).toBe(201);
    await request(app.getHttpServer())
      .post(`/contracts/${create.body.id}/sign`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({});

    // El negocio cobra solo (domiciliación): no tener método de pago cuenta.
    const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    try {
      const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
      await admin.goCardlessSettings.create({
        data: {
          tenantId: tenant.id,
          accessTokenEncrypted: 'x',
          webhookSecretEncrypted: 'x',
          enabled: true,
        },
      });
    } finally {
      await admin.$disconnect();
    }

    const res = await request(app.getHttpServer())
      .get('/analytics/churn-risk')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.summary.total).toBe(1);
    // 25 (vence pronto sin auto-renovación) + 15 (sin método de pago) = 40 → medium.
    expect(res.body.summary.medium).toBe(1);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item.level).toBe('medium');
    expect(item.score).toBe(40);
    expect(item.contractId).toBe(create.body.id);
    expect(item.factors.length).toBeGreaterThanOrEqual(2);
  });

  it('pricing suggestions: 50% de ocupación recomienda bajar precio', async () => {
    const owner = await registerVerifiedUser(app, 'ins-pricing');
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 2,
      pricePerUnit: 80,
    });
    const customerId = await createCustomer(app, owner.accessToken);

    // Firmar un contrato sobre 1 de las 2 units → 50% ocupación del tipo.
    const create = await request(app.getHttpServer())
      .post('/contracts')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerId,
        unitId: unitIds[0]!,
        startDate: isoDate(-5),
        priceMonthly: 80,
      });
    expect(create.status).toBe(201);
    await request(app.getHttpServer())
      .post(`/contracts/${create.body.id}/sign`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({});

    const res = await request(app.getHttpServer())
      .get('/analytics/pricing-suggestions')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item.totalUnits).toBe(2);
    expect(item.occupiedUnits).toBe(1);
    expect(item.occupancy).toBe(50);
    expect(item.currentPrice).toBe(80);
    expect(item.action).toBe('lower');
    // 50 % frente al 88 % objetivo → −10 % de demanda; sin competencia, paso de 4 %.
    expect(item.changePct).toBe(-3.7);
    expect(item.suggestedPrice).toBe(77);

    // Aplicar la sugerencia: fija el precio de catálogo del tipo en 77.
    const applied = await request(app.getHttpServer())
      .post('/analytics/pricing-suggestions/apply')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ unitTypeId: item.unitTypeId, price: item.suggestedPrice });
    expect(applied.status).toBe(201);
    expect(applied.body).toMatchObject({ previousPrice: 80, newPrice: 77 });

    // La sugerencia recalculada ya muestra el precio nuevo como actual.
    const after = await request(app.getHttpServer())
      .get('/analytics/pricing-suggestions')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(after.body.items[0].currentPrice).toBe(77);
  });

  it('forecast: refleja el MRR actual y proyecta el horizonte solicitado', async () => {
    const owner = await registerVerifiedUser(app, 'ins-forecast');
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 2,
      pricePerUnit: 120,
    });
    const customerId = await createCustomer(app, owner.accessToken);

    const create = await request(app.getHttpServer())
      .post('/contracts')
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({
        customerId,
        unitId: unitIds[0]!,
        startDate: isoDate(-5),
        priceMonthly: 120,
      });
    expect(create.status).toBe(201);
    await request(app.getHttpServer())
      .post(`/contracts/${create.body.id}/sign`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({});

    const res = await request(app.getHttpServer())
      .get('/analytics/forecast?months=4')
      .set('Authorization', `Bearer ${owner.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.current.activeContracts).toBe(1);
    expect(res.body.current.mrr).toBe(120);
    expect(res.body.current.totalUnits).toBe(2);
    expect(res.body.points).toHaveLength(4);
    expect(res.body.assumptions.avgContractValue).toBe(120);
    expect(res.body.points[0].yearMonth).toMatch(/^\d{4}-\d{2}$/);
  });
});
