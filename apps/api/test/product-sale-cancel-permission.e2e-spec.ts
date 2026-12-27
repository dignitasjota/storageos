import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * Cancelar una venta ya cobrada devuelve el dinero: exige `invoices:refund`.
 * Sin cobrar, basta con poder vender.
 */
const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

describe('Cancelar ventas: permiso de devolución (e2e)', () => {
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

  it('cobrada: solo quien puede devolver dinero; sin cobrar: quien puede vender', async () => {
    const owner = await registerVerifiedUser(app, 'salerefund');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const { facilityId } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken);
    const product = await http()
      .post('/products')
      .set(auth)
      .send({ sku: 'CANDADO', name: 'Candado', price: 10 })
      .expect(201);
    const productId = product.body.id as string;
    await http()
      .put(`/products/${productId}/stock`)
      .set(auth)
      .send({ facilityId, quantity: 10 })
      .expect(200);

    const sell = (paymentMethod: 'cash' | 'pending') =>
      http()
        .post('/product-sales')
        .set(auth)
        .send({ facilityId, customerId, items: [{ productId, quantity: 1 }], paymentMethod })
        .expect(201);
    const paid = await sell('cash');
    const unpaid = await sell('pending');
    expect(paid.body.refundableAmount).toBeCloseTo(12.1);
    expect(unpaid.body.refundableAmount).toBe(0);

    for (const role of ['staff', 'manager'] as const) {
      const headers = await scopedUser(app, owner, { role, facilityIds: [facilityId] });
      const res = await http()
        .post(`/product-sales/${paid.body.id}/cancel`)
        .set(headers)
        .send({})
        .expect(403);
      expect(res.body.code).toBe('refund_permission_required');
      expect(res.body.message).toContain('propietario');
    }
    // Nada ha cambiado: ni la venta, ni el dinero, ni el stock.
    const sale = await db.productSale.findUniqueOrThrow({ where: { id: paid.body.id } });
    expect(sale.status).toBe('paid');
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: paid.body.invoiceId } });
    expect(Number(invoice.amountRefunded)).toBe(0);
    const stock = await http().get(`/products/${productId}/stock`).set(auth).expect(200);
    expect(stock.body[0].quantity).toBe(8);

    // La no cobrada la sigue cancelando un empleado.
    const staff = await scopedUser(app, owner, { role: 'staff', facilityIds: [facilityId] });
    await http().post(`/product-sales/${unpaid.body.id}/cancel`).set(staff).send({}).expect(200);

    // El propietario sí, y se devuelve el dinero.
    await http().post(`/product-sales/${paid.body.id}/cancel`).set(auth).send({}).expect(200);
    const after = await db.invoice.findUniqueOrThrow({ where: { id: paid.body.invoiceId } });
    expect(Number(after.amountRefunded)).toBeCloseTo(Number(after.total));
  });
});
