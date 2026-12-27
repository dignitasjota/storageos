import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PaymentCoherenceCron } from '../src/modules/billing/payment-coherence.cron';

import { registerVerifiedUser } from './helpers/auth-flow';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/** Borrado lógico en las lecturas, borrado de un trastero cedido y coherencia de cobros. */
const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

describe('Integridad (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  async function owner(slug: string) {
    const user = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: user.slug } });
    return { ...user, auth, tenantId: tenant.id };
  }

  it('un trastero con una cesión terminada no se borra', async () => {
    const s = await owner('integrity-cession');
    const f = await createFacilityWithUnits(app, s.accessToken, { unitsCount: 1 });
    await setTenantFeatureOverride(s.slug, 'unit_cession', true);
    const unitId = f.unitIds[0]!;
    await http()
      .post(`/units/${unitId}/cession`)
      .set(s.auth)
      .send({ holderName: 'Ana', months: 1 })
      .expect(201);
    await http()
      .post(`/units/${unitId}/cession/end`)
      .set(s.auth)
      .send({ status: 'available' })
      .expect(200);

    const res = await http().delete(`/units/${unitId}`).set(s.auth);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('unit_has_history');
    expect(await db.unitCession.count({ where: { unitId } })).toBe(1);
  });

  it('el buscador no devuelve contratos ni facturas borrados', async () => {
    const s = await owner('integrity-search');
    const customerId = await createCustomer(app, s.accessToken);
    const { contractId } = await signedContractFor(app, s.accessToken, {
      id: customerId,
    });
    const contract = await db.contract.findUniqueOrThrow({ where: { id: contractId } });
    const series = await db.invoiceSeries.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    const invoice = await db.invoice.create({
      data: {
        tenantId: s.tenantId,
        seriesId: series.id,
        sequenceNumber: 0,
        invoiceNumber: 'BORRADA-777',
        status: 'draft',
      },
    });
    const search = async (q: string) =>
      JSON.stringify((await http().get('/search').query({ q }).set(s.auth).expect(200)).body);
    expect(await search(contract.contractNumber)).toContain(contractId);
    expect(await search('BORRADA-777')).toContain(invoice.id);

    await db.contract.update({ where: { id: contractId }, data: { deletedAt: new Date() } });
    await db.invoice.update({ where: { id: invoice.id }, data: { deletedAt: new Date() } });
    expect(await search(contract.contractNumber)).not.toContain(contractId);
    expect(await search('BORRADA-777')).not.toContain(invoice.id);
  });

  it('avisa al super admin de una factura que no cuadra con sus cobros', async () => {
    const s = await owner('integrity-coherence');
    const series = await db.invoiceSeries.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    const cron = app.get(PaymentCoherenceCron);
    const before = await cron.run();
    await db.invoice.create({
      data: {
        tenantId: s.tenantId,
        seriesId: series.id,
        sequenceNumber: 1,
        invoiceNumber: 'FA-DESCUADRE',
        status: 'paid',
        total: 10,
        amountPaid: 10,
      },
    });
    const after = await cron.run();
    expect(after.invoices).toBe(before.invoices + 1);
    expect(
      await db.superAdminNotification.count({ where: { type: 'billing.payment_mismatch' } }),
    ).toBeGreaterThan(0);
  });
});
