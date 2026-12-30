import request from 'supertest';

import { registerVerifiedUser } from '../helpers/auth-flow';
import { ensureDefaultSeries } from '../helpers/billing-fixtures';
import { createCustomer } from '../helpers/customer-fixtures';
import { createFacilityWithUnits } from '../helpers/facility-fixtures';
import { deleteAllMessages, waitForEmail } from '../helpers/mailpit';
import { cleanupTestTenants } from '../helpers/tenant-fixtures';
import { createTestApp } from '../helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Modo recuperación del worker: la compra de accesorios y el pase nocturno
 * responden 503 `recovery_blocked` ANTES de crear venta, factura, stock o PIN.
 * Se activa el modo en el propio proceso del test (la guarda lee el entorno en
 * cada llamada) y se restaura al terminar.
 */
describe('Recuperación: compras del portal bloqueadas (e2e)', () => {
  let app: INestApplication;
  const saved = process.env.RECOVERY_WORKER_MODE;

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    app = await createTestApp();
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.RECOVERY_WORKER_MODE;
    else process.env.RECOVERY_WORKER_MODE = saved;
    await app.close();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  async function portalLogin(slug: string, email: string): Promise<string> {
    await request(app.getHttpServer())
      .post('/portal/login/request')
      .send({ tenantSlug: slug, email })
      .expect(204);
    const mail = await waitForEmail(email, { subjectIncludes: 'Accede' });
    const token = mail.Text.match(/token=([0-9a-f]{32}\.[A-Za-z0-9_-]+)/)?.[1];
    const consume = await request(app.getHttpServer())
      .post('/portal/login/consume')
      .send({ token });
    return consume.body.accessToken as string;
  }

  it('en recuperación la compra responde 503 y no crea venta, factura ni stock', async () => {
    const owner = await registerVerifiedUser(app, 'rpshop');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const email = `rpshop-${Date.now()}@e2e.local`;
    const { facilityId, unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 1,
    });
    const customerId = await createCustomer(app, owner.accessToken, { email });
    await ensureDefaultSeries(app, owner.accessToken);

    const prod = await request(app.getHttpServer())
      .post('/products')
      .set(auth)
      .send({ sku: 'RLOCK', name: 'Candado', type: 'lock', price: 10, taxRate: 21 });
    const productId = prod.body.id as string;
    await request(app.getHttpServer())
      .put(`/products/${productId}/stock`)
      .set(auth)
      .send({ facilityId, quantity: 5 })
      .expect(200);

    const create = await request(app.getHttpServer())
      .post('/contracts')
      .set(auth)
      .send({ customerId, unitId: unitIds[0], startDate: '2026-01-01', priceMonthly: 80 });
    await request(app.getHttpServer())
      .post(`/contracts/${create.body.id}/sign`)
      .set(auth)
      .expect(200);

    const portalToken = await portalLogin(owner.slug, email);
    const pAuth = { Authorization: `Bearer ${portalToken}` };
    const invoicesBefore = await request(app.getHttpServer()).get('/portal/me/invoices').set(pAuth);

    process.env.RECOVERY_WORKER_MODE = 'true';
    try {
      const buy = await request(app.getHttpServer())
        .post('/portal/me/purchases')
        .set(pAuth)
        .send({ items: [{ productId, quantity: 2 }] });
      expect(buy.status).toBe(503);
      expect(buy.body.code).toBe('recovery_blocked');

      const pass = await request(app.getHttpServer())
        .post('/portal/me/access/night-pass')
        .set(pAuth);
      expect(pass.status).toBe(503);
      expect(pass.body.code).toBe('recovery_blocked');
    } finally {
      delete process.env.RECOVERY_WORKER_MODE;
    }

    const after = await request(app.getHttpServer()).get('/portal/me/products').set(pAuth);
    expect(after.body.find((p: { id: string }) => p.id === productId).totalStock).toBe(5);
    const invoicesAfter = await request(app.getHttpServer()).get('/portal/me/invoices').set(pAuth);
    expect(invoicesAfter.body).toHaveLength(invoicesBefore.body.length);
  });
});
