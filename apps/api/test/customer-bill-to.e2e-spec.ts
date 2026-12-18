import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

/**
 * «Facturar a otros datos»: el inquilino contrata con sus datos y sus facturas
 * salen a nombre de su empresa.
 */
describe('Datos de facturación del inquilino (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  it('las facturas nuevas salen a nombre de la empresa y las emitidas no cambian', async () => {
    const owner = await registerVerifiedUser(app, 'billto');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const customerId = await createCustomer(app, owner.accessToken);

    // Una factura antes, con sus datos de contacto.
    const before = await createDraftInvoice(app, owner.accessToken, customerId);
    await http().post(`/invoices/${before}/issue`).set(auth).expect(200);

    // NIF que no es válido.
    const bad = await http()
      .put(`/customers/${customerId}/bill-to`)
      .set(auth)
      .send({ billTo: { name: 'Ruiz Reformas SL', taxId: 'B12345678' } });
    expect(bad.status).toBe(400);

    const set = await http()
      .put(`/customers/${customerId}/bill-to`)
      .set(auth)
      .send({
        billTo: {
          name: 'Ruiz Reformas SL',
          taxId: 'b-12345674',
          address: 'Polígono Fuente del Jarro, 3',
          postalCode: '46988',
          city: 'Paterna',
        },
      })
      .expect(200);
    expect(set.body.billTo).toEqual({
      name: 'Ruiz Reformas SL',
      taxId: 'B12345674',
      address: 'Polígono Fuente del Jarro, 3',
      postalCode: '46988',
      city: 'Paterna',
      country: 'ES',
    });

    const after = await createDraftInvoice(app, owner.accessToken, customerId);
    await http().post(`/invoices/${after}/issue`).set(auth).expect(200);
    const [old, fresh] = await Promise.all([
      admin.invoice.findUniqueOrThrow({ where: { id: before } }),
      admin.invoice.findUniqueOrThrow({ where: { id: after } }),
    ]);
    expect(fresh).toMatchObject({
      customerNameSnapshot: 'Ruiz Reformas SL',
      customerTaxIdSnapshot: 'B12345674',
      customerAddressSnapshot: 'Polígono Fuente del Jarro, 3, 46988 Paterna',
    });
    expect(old.customerNameSnapshot).not.toBe('Ruiz Reformas SL');

    // Quitarlos vuelve a los datos de contacto.
    const removed = await http()
      .put(`/customers/${customerId}/bill-to`)
      .set(auth)
      .send({ billTo: null })
      .expect(200);
    expect(removed.body.billTo).toBeNull();
    const row = await admin.customer.findUniqueOrThrow({ where: { id: customerId } });
    expect(row.billToTaxId).toBeNull();
  });
});
