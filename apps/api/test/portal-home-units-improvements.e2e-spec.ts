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

const DAY = 86_400_000;

describe('Área de clientes: mejoras de cambio, contratar, local y datos (e2e)', () => {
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

  it('cambio: el equipo propone la cuota y el inquilino la acepta', async () => {
    const s = await setup('mcambio');
    const type = await s.unitType();
    const target = await s.unit(type);
    const created = await http()
      .post('/portal/me/unit-change-requests')
      .set(s.portal)
      .send({ contractId: s.contract.contractId, targetUnitId: target, note: '' })
      .expect(201);
    const respond = (accept: boolean) =>
      http()
        .post(`/portal/me/unit-change-requests/${created.body.id}/respond`)
        .set(s.portal)
        .send({ accept });
    await respond(true).expect(404);

    const proposed = await http()
      .post(`/unit-change-requests/${created.body.id}/propose`)
      .set(s.auth)
      .send({ price: 70, date: iso(3) })
      .expect(200);
    expect(proposed.body.proposal).toMatchObject({ price: 70, priceWithVat: 84.7 });

    const accepted = await respond(true).expect(200);
    expect(accepted.body.proposal.acceptedAt).toBeTruthy();
    await respond(false).expect(404);

    // Una propuesta nueva hay que volver a aceptarla; rechazarla anula la solicitud.
    await http()
      .post(`/unit-change-requests/${created.body.id}/propose`)
      .set(s.auth)
      .send({ price: 75 })
      .expect(200);
    const declined = await respond(false).expect(200);
    expect(declined.body.status).toBe('cancelled');
  });

  it('contratar: fecha de inicio y plano del trastero', async () => {
    const s = await setup('mcontratar');
    const type = await s.unitType();
    const unit = await s.unit(type);
    const floor = await db.facilityFloor.create({
      data: { facilityId: s.contract.facilityId, name: 'Planta 1', floorNumber: 9 },
    });
    await db.unit.update({
      where: { id: unit },
      data: { floorId: floor.id, planX: 10, planY: 10 },
    });
    const plan = await http().get(`/portal/me/units/${unit}/plan`).set(s.portal).expect(200);
    expect(plan.body.plan.units).toEqual([expect.objectContaining({ mine: true })]);
    // Un trastero que no puede contratar no tiene plano para él.
    await http().get(`/portal/me/units/${s.contract.unitId}/plan`).set(s.portal).expect(404);

    const book = (startDate: string) =>
      http().post('/portal/me/contracts').set(s.portal).send({ unitId: unit, startDate });
    expect((await book(iso(-1)).expect(400)).body.code).toBe('invalid_start_date');
    expect((await book(iso(90)).expect(400)).body.code).toBe('invalid_start_date');
    const ok = await book(iso(10)).expect(201);
    const contract = await db.contract.findUniqueOrThrow({ where: { id: ok.body.contractId } });
    expect(contract.startDate.toISOString().slice(0, 10)).toBe(iso(10));
  });

  it('tu local y mis datos: normas, email de facturación y copia de los datos', async () => {
    const s = await setup('mdatos');
    await http()
      .patch(`/facilities/${s.contract.facilityId}`)
      .set(s.auth)
      .send({ houseRules: 'No se puede guardar comida.' })
      .expect(200);
    const facilities = await http().get('/portal/me/facilities').set(s.portal).expect(200);
    expect(facilities.body[0]).toMatchObject({
      houseRules: 'No se puede guardar comida.',
      timezone: 'Europe/Madrid',
      myUnits: [{ floorName: 'Planta principal' }],
    });
    const account = await http().get('/portal/me/account').set(s.portal).expect(200);
    expect(account.body.bookingUrl).toContain(s.owner.slug);

    await db.customer.update({
      where: { id: s.customerId },
      data: { customerType: 'business', companyName: 'Cajas SL' },
    });
    const patched = await http()
      .patch('/portal/me/profile')
      .set(s.portal)
      .send({ billingEmail: 'Facturas@Cajas.es' })
      .expect(200);
    expect(patched.body.billingEmail).toBe('facturas@cajas.es');

    await db.customerMessage.create({
      data: {
        tenantId: s.tenant.id,
        customerId: s.customerId,
        senderType: 'staff',
        body: 'NOTA INTERNA DEL EQUIPO',
        isInternal: true,
      },
    });
    const data = await http().get('/portal/me/data').set(s.portal).expect(200);
    expect(data.body.profile.companyName).toBe('Cajas SL');
    expect(data.body.contracts).toHaveLength(1);
    expect(JSON.stringify(data.body)).not.toContain('NOTA INTERNA');
  });
});
