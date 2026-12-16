import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { signedContractFor } from './helpers/contract-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { madridDate } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY = 86_400_000;

describe('Área de clientes: contratar, cambio, datos e inicio (e2e)', () => {
  let app: INestApplication;
  const db = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_ADMIN_URL! } } });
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

  const iso = (days: number) => madridDate(days).toISOString().slice(0, 10);

  async function setup(suffix: string) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${suffix}-${Date.now()}@e2e.local`,
    });
    const link = await http().post(`/customers/${customerId}/portal-link`).set(auth);
    const session = await http()
      .post('/portal/login/consume')
      .send({ token: new URL(link.body.url as string).searchParams.get('token') });
    const portal = { Authorization: `Bearer ${session.body.accessToken as string}` };
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug: owner.slug } });
    const contract = await signedContractFor(app, owner.accessToken, { id: customerId });
    const unitType = async () =>
      (
        await http()
          .post('/unit-types')
          .set(auth)
          .send({ name: `T${Math.random().toString(36).slice(2, 6)}`, defaultPriceMonthly: 60 })
      ).body.id as string;
    const unit = async (unitTypeId: string) =>
      (
        await http()
          .post('/units')
          .set(auth)
          .send({
            facilityId: contract.facilityId,
            unitTypeId,
            code: `U${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
            widthM: 2,
            depthM: 2,
            heightM: 2,
            basePriceMonthly: 60,
          })
      ).body.id as string;
    const invoice = async (contractId?: string) => {
      const created = await http()
        .post('/invoices')
        .set(auth)
        .send({
          customerId,
          ...(contractId ? { contractId } : {}),
          invoiceType: 'F1',
          items: [{ description: 'Cuota', quantity: 1, unitPrice: 100, taxRate: 21 }],
        })
        .expect(201);
      await http().post(`/invoices/${created.body.id}/issue`).set(auth).send({}).expect(200);
      return created.body.id as string;
    };
    const overdue = (id: string) =>
      db.invoice.update({
        where: { id },
        data: { status: 'overdue', dueDate: new Date(Date.now() - 20 * DAY) },
      });
    return { owner, auth, portal, tenant, customerId, contract, unitType, unit, invoice, overdue };
  }

  it('contratar: uno sin pagar a la vez, con aviso, anulable y sin deuda', async () => {
    const s = await setup('pcontratar');
    const type = await s.unitType();
    const first = await s.unit(type);
    const second = await s.unit(type);
    const book = (unitId: string) =>
      http().post('/portal/me/contracts').set(s.portal).send({ unitId, months: 1 });

    const ok = await book(first).expect(201);
    const blocked = await book(second).expect(409);
    expect(blocked.body.code).toBe('booking_pending_payment');

    await wait(400);
    const pending = await http()
      .get('/portal/me/contracts/pending-signature')
      .set(s.portal)
      .expect(200);
    expect(pending.body).toHaveLength(1);
    expect(pending.body[0]).toMatchObject({ cancellable: true, signed: false });

    // No puede anular un contrato que no reservó él.
    await http()
      .delete(`/portal/me/contracts/${s.contract.contractId}/booking`)
      .set(s.portal)
      .expect(404);
    await http()
      .delete(`/portal/me/contracts/${ok.body.contractId}/booking`)
      .set(s.portal)
      .expect(204);
    expect((await db.unit.findUniqueOrThrow({ where: { id: first } })).status).toBe('available');

    const debt = await s.invoice();
    await s.overdue(debt);
    const withDebt = await book(second).expect(409);
    expect(withDebt.body.code).toBe('booking_with_debt');

    // Con un plan de pagos al día, sí puede.
    await http()
      .post('/payment-plans')
      .set(s.auth)
      .send({
        customerId: s.customerId,
        invoiceIds: [debt],
        installmentsCount: 2,
        firstDueDate: iso(5),
        notifyCustomer: false,
      })
      .expect(201);
    const account = await http().get('/portal/me/account').set(s.portal).expect(200);
    expect(account.body.overdue).toBeNull();
    expect(account.body.plan).toMatchObject({
      invoiceIds: [debt],
      installments: [{ amount: 60.5 }],
    });
    await book(second).expect(201);
  });

  it('lista de espera: el trastero guardado se contrata desde el área', async () => {
    const s = await setup('pespera');
    const type = await s.unitType();
    const held = await s.unit(type);
    await db.unit.update({ where: { id: held }, data: { status: 'occupied' } });
    await http()
      .post('/portal/me/waitlist')
      .set(s.portal)
      .send({ facilityId: s.contract.facilityId, unitTypeId: type })
      .expect(201);
    await db.unit.update({ where: { id: held }, data: { status: 'maintenance' } });
    await http()
      .post(`/units/${held}/change-status`)
      .set(s.auth)
      .send({ status: 'available' })
      .expect(200);
    await wait(900);

    const list = await http().get('/portal/me/available-units').set(s.portal).expect(200);
    const row = (list.body as { id: string; heldUntil: string | null }[]).find(
      (u) => u.id === held,
    );
    expect(row?.heldUntil).toBeTruthy();
    const view = await http().get('/portal/me/waitlist').set(s.portal).expect(200);
    expect(view.body.entries[0].holdUntil).toBeTruthy();

    await http()
      .post(`/portal/me/units/${held}/quote`)
      .set(s.portal)
      .send({ months: 1 })
      .expect(200);
    await http()
      .post('/portal/me/contracts')
      .set(s.portal)
      .send({ unitId: held, months: 1 })
      .expect(201);
    const entry = await db.waitlistEntry.findFirstOrThrow({ where: { customerId: s.customerId } });
    expect(entry.status).toBe('converted');
  });

  it('cambio: solo entre iguales, sin pasar de la baja y anulable', async () => {
    const s = await setup('pcambio');
    const type = await s.unitType();
    const target = await s.unit(type);
    const houseType = await s.unitType();
    await db.unitType.update({ where: { id: houseType }, data: { propertyKind: 'housing' } });
    const house = await s.unit(houseType);
    const ask = (targetUnitId: string, desiredDate: string) =>
      http()
        .post('/portal/me/unit-change-requests')
        .set(s.portal)
        .send({ contractId: s.contract.contractId, targetUnitId, desiredDate, note: '' });

    expect((await ask(house, iso(1)).expect(400)).body.code).toBe('unit_not_available');
    expect((await ask(target, iso(400)).expect(400)).body.code).toBe('invalid_date');
    const created = await ask(target, iso(1)).expect(201);
    await http()
      .delete(`/portal/me/unit-change-requests/${created.body.id}`)
      .set(s.portal)
      .expect(204);
    await http()
      .delete(`/portal/me/unit-change-requests/${created.body.id}`)
      .set(s.portal)
      .expect(404);
    await ask(target, iso(2)).expect(201);
  });

  it('mis datos: no se vacían, dejan rastro y anulan la verificación', async () => {
    const s = await setup('pdatos');
    await db.customer.update({
      where: { id: s.customerId },
      data: {
        kycVerified: true,
        documentType: 'DNI',
        documentNumber: '12345678Z',
        address: 'Calle 1',
        city: 'Madrid',
        postalCode: '28001',
      },
    });
    const patch = (body: object) => http().patch('/portal/me/profile').set(s.portal).send(body);

    for (const body of [{ firstName: '' }, { documentNumber: '' }, { address: '' }]) {
      expect((await patch(body).expect(400)).body.code).toBe('required_field');
    }
    await patch({ country: 'ZZ' }).expect(400);
    await patch({ phone: 'hola' }).expect(400);

    await patch({ phone: '+34 600 111 222' }).expect(200);
    let customer = await db.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    expect(customer.kycVerified).toBe(true);

    // El documento con el que se le verificó no lo puede borrar.
    const doc = await db.customerDocument.create({
      data: {
        tenantId: s.tenant.id,
        customerId: s.customerId,
        type: 'id_front',
        fileUrl: 'x',
        fileName: 'dni.jpg',
        mimeType: 'image/jpeg',
        fileSize: 1,
      },
    });
    const asked = await db.customerDocumentRequest.create({
      data: {
        tenantId: s.tenant.id,
        customerId: s.customerId,
        type: 'id_front',
        status: 'fulfilled',
        documentId: doc.id,
      },
    });
    const locked = await http().delete(`/portal/me/documents/${doc.id}`).set(s.portal).expect(400);
    expect(locked.body.code).toBe('document_verified');

    await patch({ documentNumber: '87654321X' }).expect(200);
    customer = await db.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    expect(customer.kycVerified).toBe(false);
    const audit = await db.auditLog.findFirst({
      where: { tenantId: s.tenant.id, action: 'customer.profile_updated_by_customer' },
    });
    expect(audit).not.toBeNull();
    const notice = await db.notification.count({
      where: { tenantId: s.tenant.id, type: 'customer.profile_updated' },
    });
    expect(notice).toBe(1);

    // Ya sin verificar, al borrarlo lo pedido vuelve a estar pendiente.
    await http().delete(`/portal/me/documents/${doc.id}`).set(s.portal).expect(204);
    const reopened = await db.customerDocumentRequest.findUniqueOrThrow({
      where: { id: asked.id },
    });
    expect(reopened.status).toBe('pending');
  });

  it('tu local: sin contacto propio enseña el del negocio', async () => {
    const s = await setup('plocal');
    await db.tenant.update({
      where: { id: s.tenant.id },
      data: { contactPhone: '600111222', contactEmail: 'hola@e2e.local' },
    });
    const res = await http().get('/portal/me/facilities').set(s.portal).expect(200);
    expect(res.body[0]).toMatchObject({
      contactPhone: '600111222',
      contactEmail: 'hola@e2e.local',
    });
  });
});
