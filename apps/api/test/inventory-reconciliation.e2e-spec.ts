import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Reconciliación de inventario: detecta trasteros cuyo estado no cuadra con sus
 * contratos (ocupado sin contrato vivo, etc.).
 */
describe('Reconciliación de inventario (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('detecta un trastero ocupado sin contrato vivo', async () => {
    const owner = await registerVerifiedUser(app, 'inventory');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });

    // Sin descuadres al principio.
    const before = await request(app.getHttpServer()).get('/inventory/issues').set(auth);
    expect(before.status).toBe(200);
    expect(before.body).toHaveLength(0);

    // Forzamos un trastero a `occupied` sin ningún contrato → estado imposible.
    const admin = app.get(PrismaAdminService);
    await admin.unit.update({ where: { id: unitIds[0] }, data: { status: 'occupied' } });

    const after = await request(app.getHttpServer()).get('/inventory/issues').set(auth);
    expect(after.status).toBe(200);
    expect(after.body).toHaveLength(1);
    expect(after.body[0].unitId).toBe(unitIds[0]);
    expect(after.body[0].currentStatus).toBe('occupied');
    expect(after.body[0].expectedStatus).toBe('available');
  });

  it('detecta un borrador olvidado que retiene y un contrato sobre un trastero cedido', async () => {
    const owner = await registerVerifiedUser(app, 'inventory-2');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 2 });
    const customerId = await createCustomer(app, owner.accessToken);
    const admin = app.get(PrismaAdminService);
    const base = {
      tenantId: owner.tenantId,
      customerId,
      priceMonthly: 50,
      startDate: new Date('2026-01-01'),
    };
    await admin.contract.create({
      data: { ...base, unitId: unitIds[0]!, contractNumber: 'INV-1', status: 'draft' },
    });
    await admin.$executeRaw`UPDATE contracts SET updated_at = now() - interval '30 days'
      WHERE tenant_id = ${owner.tenantId}::uuid AND contract_number = 'INV-1'`;
    await admin.contract.create({
      data: { ...base, unitId: unitIds[1]!, contractNumber: 'INV-2', status: 'active' },
    });
    await admin.unit.update({ where: { id: unitIds[0] }, data: { status: 'reserved' } });
    await admin.unit.update({ where: { id: unitIds[1] }, data: { status: 'ceded' } });

    const res = await request(app.getHttpServer()).get('/inventory/issues').set(auth).expect(200);
    const reasons = Object.fromEntries(
      (res.body as { unitId: string; reason: string; fixable: boolean }[]).map((i) => [
        i.unitId,
        [i.fixable, i.reason],
      ]),
    );
    expect(reasons[unitIds[0]!]![0]).toBe(false);
    expect(reasons[unitIds[0]!]![1]).toContain('borrador');
    // El cedido sin cesión manda sobre el contrato: se revisa primero.
    expect(reasons[unitIds[1]!]).toBeDefined();
  });
});
