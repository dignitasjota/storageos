import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/** Revisión de Contratos y Facturas del área de clientes (2026-12-16). */
describe('Área de clientes: contratos y facturas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
    await admin.$disconnect();
    await cleanupTestTenants();
  });

  async function setup(tag: string, extra: Record<string, unknown> = {}) {
    const owner = await registerVerifiedUser(app, tag);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: 1 });
    const customerId = await createCustomer(app, owner.accessToken);
    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: '2026-01-01',
        priceMonthly: 100,
        depositAmount: 0,
        ...extra,
      })
      .expect(201);
    const contractId = contract.body.id as string;
    await http().post(`/contracts/${contractId}/sign`).set(auth).send({}).expect(200);
    const link = await http().post(`/customers/${customerId}/portal-link`).set(auth).expect(201);
    const token = new URL(link.body.url as string).searchParams.get('token');
    const session = await http().post('/portal/login/consume').send({ token }).expect(200);
    const portal = { Authorization: `Bearer ${session.body.accessToken as string}` };
    return { auth, portal, customerId, contractId };
  }

  const contractOf = (id: string) => admin.contract.findUniqueOrThrow({ where: { id } });

  it('una factura anulada no se debe y su rectificativa sale como abono', async () => {
    const x = await setup('pcr-rect');
    const draft = await http()
      .post('/invoices')
      .set(x.auth)
      .send({
        customerId: x.customerId,
        contractId: x.contractId,
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    await http().post(`/invoices/${draft.body.id}/issue`).set(x.auth).expect(200);
    await http()
      .post(`/invoices/${draft.body.id}/cancel`)
      .set(x.auth)
      .send({ reason: 'error' })
      .expect(200);

    const list = await http().get('/portal/me/invoices').set(x.portal).expect(200);
    const rows = list.body as {
      id: string;
      invoiceNumber: string;
      amountPending: number;
      creditForNumber: string | null;
    }[];
    const original = rows.find((r) => r.id === draft.body.id)!;
    expect(original.amountPending).toBe(0);
    const credit = rows.find((r) => r.id !== draft.body.id)!;
    expect(credit.creditForNumber).toBe(original.invoiceNumber);
  });

  it('la oferta para quedarse no sube la cuota y devuelve el descuento al caducar', async () => {
    const x = await setup('pcr-ret', { discountAmount: 20, discountReason: 'Promoción' });
    await http().post(`/contracts/${x.contractId}/request-end`).set(x.auth).send({}).expect(200);
    // Peor que lo que ya tiene: no se puede ofrecer.
    const worse = await http()
      .post(`/contracts/${x.contractId}/retention-offers`)
      .set(x.auth)
      .send({ discountType: 'percentage', discountValue: 10, months: 3 })
      .expect(400);
    expect(worse.body.code).toBe('offer_not_better');
    const offer = await http()
      .post(`/contracts/${x.contractId}/retention-offers`)
      .set(x.auth)
      .send({ discountType: 'percentage', discountValue: 30, months: 3 })
      .expect(201);
    const seen = await http().get('/portal/me/retention-offers').set(x.portal).expect(200);
    expect(seen.body[0]).toMatchObject({ currentPriceMonthly: 96.8, discountedPriceMonthly: 84.7 });
    await http()
      .post(`/portal/me/retention-offers/${offer.body.id}/accept`)
      .set(x.portal)
      .expect(200);
    expect(Number((await contractOf(x.contractId)).discountAmount)).toBe(30);

    const { RetentionService } = await import('../src/modules/retention/retention.service');
    await admin.contract.update({
      where: { id: x.contractId },
      data: { discountExpiresAt: new Date(Date.now() - 1000) },
    });
    await app.get(RetentionService).revertExpiredDiscounts();
    expect(Number((await contractOf(x.contractId)).discountAmount)).toBe(20);
  });

  it('con el contrato terminado no hay oferta que aceptar, y sale entre los anteriores', async () => {
    const x = await setup('pcr-ended');
    await http().post(`/contracts/${x.contractId}/request-end`).set(x.auth).send({}).expect(200);
    const offer = await http()
      .post(`/contracts/${x.contractId}/retention-offers`)
      .set(x.auth)
      .send({ discountType: 'percentage', discountValue: 20, months: 3 })
      .expect(201);
    await http().post(`/contracts/${x.contractId}/end`).set(x.auth).send({}).expect(200);

    const offers = await http().get('/portal/me/retention-offers').set(x.portal).expect(200);
    expect(offers.body).toEqual([]);
    await http()
      .post(`/portal/me/retention-offers/${offer.body.id}/accept`)
      .set(x.portal)
      .expect(400);
    const past = await http().get('/portal/me/contracts/past').set(x.portal).expect(200);
    expect(past.body).toHaveLength(1);
    expect(past.body[0]).toMatchObject({ id: x.contractId, status: 'ended' });
  });

  it('la baja tiene tope, se puede alargar y sigue habiendo próximo cargo', async () => {
    const x = await setup('pcr-moveout');
    await admin.contract.update({
      where: { id: x.contractId },
      data: { moveOutEndOfMonth: false },
    });
    const base = `/portal/me/contracts/${x.contractId}`;
    const far = await http()
      .post(`${base}/request-move-out`)
      .set(x.portal)
      .send({ endDate: '2099-12-31' })
      .expect(400);
    expect(far.body.code).toBe('move_out_too_far');

    await http()
      .post(`${base}/request-move-out`)
      .set(x.portal)
      .send({ endDate: madridToday(75) })
      .expect(200);
    const account = await http().get('/portal/me/account').set(x.portal).expect(200);
    expect(account.body.nextCharge).not.toBeNull();

    // Quedan 5 días y pide 2 más: no hay que volver a avisar con 15.
    await admin.contract.update({
      where: { id: x.contractId },
      data: { endDate: new Date(`${madridToday(5)}T00:00:00Z`) },
    });
    const extended = await http()
      .post(`${base}/move-out-date`)
      .set(x.portal)
      .send({ endDate: madridToday(7) })
      .expect(200);
    expect(extended.body.endDate).toBe(madridToday(7));
  });

  it('cancelar la baja recupera la subida que se había saltado', async () => {
    const x = await setup('pcr-increase');
    const tenantId = (await contractOf(x.contractId)).tenantId;
    await http()
      .post(`/portal/me/contracts/${x.contractId}/request-move-out`)
      .set(x.portal)
      .send({
        endDate: new Date(Date.parse(madridToday()) + 40 * 86_400_000).toISOString().slice(0, 10),
      })
      .expect(200);
    const batch = await admin.rentIncrease.create({
      data: {
        tenantId,
        name: 'Subida de prueba',
        increaseType: 'percentage',
        increaseValue: 10,
        effectiveDate: new Date(`${madridToday().slice(0, 8)}01T00:00:00Z`),
        status: 'applied',
      },
    });
    const item = await admin.rentIncreaseItem.create({
      data: {
        tenantId,
        rentIncreaseId: batch.id,
        contractId: x.contractId,
        oldPrice: 100,
        newPrice: 110,
        effectiveDate: batch.effectiveDate,
        status: 'skipped',
        skipReason: 'contract_ending',
      },
    });
    await http()
      .post(`/portal/me/contracts/${x.contractId}/cancel-move-out`)
      .set(x.portal)
      .expect(200);
    const after = await admin.rentIncreaseItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.status).toBe('pending');
  });

  it('la fianza sin cobrar no sale como retenida', async () => {
    const x = await setup('pcr-dep', { depositAmount: 150, depositPaymentMethod: 'cash' });
    const list = await http().get('/portal/me/contracts').set(x.portal).expect(200);
    expect(list.body[0]).toMatchObject({ depositStatus: 'held', depositCollected: false });
  });

  it('el seguro cubre hasta fin de mes al quitarlo, con aviso al equipo', async () => {
    const x = await setup('pcr-ins');
    const plan = await http()
      .post('/insurance-plans')
      .set(x.auth)
      .send({ name: 'Básico', monthlyPrice: 5, coverageAmount: 1000, taxRate: 21 })
      .expect(201);
    const url = `/portal/me/contracts/${x.contractId}/insurance`;
    await http().put(url).set(x.portal).send({ planId: plan.body.id }).expect(200);
    const removed = await http().put(url).set(x.portal).send({ planId: null }).expect(200);
    const today = madridToday();
    const [year, month] = today.split('-').map(Number) as [number, number, number];
    const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    expect(removed.body[0]).toMatchObject({
      insurancePlanId: plan.body.id,
      insuranceEndsOn: monthEnd,
    });
    const tenantId = (await contractOf(x.contractId)).tenantId;
    expect(
      await admin.notification.count({ where: { tenantId, type: 'contract.insurance_changed' } }),
    ).toBe(2);
    // Se arrepiente: sigue como estaba.
    const kept = await http().put(url).set(x.portal).send({ planId: plan.body.id }).expect(200);
    expect(kept.body[0]).toMatchObject({ insuranceEndsOn: null });
  });
});
