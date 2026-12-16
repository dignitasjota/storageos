import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';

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

/** Mejoras de Contratos y Facturas del área de clientes (2026-12-16). */
describe('Área de clientes: ficha, baja, renovación y adelanto (e2e)', () => {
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
    const tenantId = (await admin.contract.findUniqueOrThrow({ where: { id: contractId } }))
      .tenantId;
    return { auth, portal, customerId, contractId, tenantId };
  }

  const recurring = (tenantId: string) =>
    app.get(BillingJobsService).processGenerateRecurring({ tenantId });

  const invoicesOf = (contractId: string) =>
    admin.invoice.findMany({ where: { contractId, deletedAt: null } });

  it('paga meses por adelantado: no es deuda, al cobrarse es factura y no se repite', async () => {
    const x = await setup('pcf-adv');
    const options = await http().get('/portal/me/advance-options').set(x.portal).expect(200);
    const three = (
      options.body[0].options as { months: number; total: number; periodEnd: string }[]
    ).find((o) => o.months === 3)!;
    expect(three.total).toBeGreaterThan(0);

    const created = await http()
      .post(`/portal/me/contracts/${x.contractId}/advance`)
      .set(x.portal)
      .send({ months: 3 })
      .expect(200);
    expect(created.body.total).toBe(three.total);
    const list = await http().get('/portal/me/invoices').set(x.portal).expect(200);
    expect(list.body).toEqual([]);
    const account = await http().get('/portal/me/account').set(x.portal).expect(200);
    expect(account.body.pendingNotDue).toBe(0);

    // Pedirlo otra vez sustituye al anterior.
    const again = await http()
      .post(`/portal/me/contracts/${x.contractId}/advance`)
      .set(x.portal)
      .send({ months: 3 })
      .expect(200);
    expect(await invoicesOf(x.contractId)).toHaveLength(1);

    await http()
      .post(`/invoices/${again.body.invoiceId}/mark-paid`)
      .set(x.auth)
      .send({ amount: three.total, methodType: 'card' })
      .expect(200);
    const [paid] = await invoicesOf(x.contractId);
    expect(paid).toMatchObject({ status: 'paid' });
    expect(paid!.periodEnd?.toISOString().slice(0, 10)).toBe(three.periodEnd);
    await recurring(x.tenantId);
    expect(await invoicesOf(x.contractId)).toHaveLength(1);
  });

  it('un adelanto sin pagar se descarta y el mes se factura normal', async () => {
    const x = await setup('pcf-adv2');
    const created = await http()
      .post(`/portal/me/contracts/${x.contractId}/advance`)
      .set(x.portal)
      .send({ months: 6 })
      .expect(200);
    await admin.invoice.update({
      where: { id: created.body.invoiceId },
      data: { advanceExpiresAt: new Date(Date.now() - 1000) },
    });
    await recurring(x.tenantId);
    const rows = await invoicesOf(x.contractId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(created.body.invoiceId);
  });

  it('ficha, petición de renovación y vista previa de la baja', async () => {
    const end = `${Number(madridToday().slice(0, 4)) + 1}-12-31`;
    const x = await setup('pcf-detail', { endDate: end, autoRenew: false });
    const base = `/portal/me/contracts/${x.contractId}`;
    const detail = await http().get(`${base}/detail`).set(x.portal).expect(200);
    expect(detail.body).toMatchObject({ canRequestRenewal: true, renewalRequested: false });
    expect(detail.body.priceHistory[0].monthlyWithVat).toBe(121);
    await http().post(`${base}/renewal-request`).set(x.portal).send({ months: 12 }).expect(200);
    await http().post(`${base}/renewal-request`).set(x.portal).send({ months: 12 }).expect(200);
    expect(
      await admin.notification.count({
        where: { tenantId: x.tenantId, type: 'contract.renewal_requested' },
      }),
    ).toBe(1);

    const preview = await http()
      .get(`${base}/move-out-preview?endDate=${madridToday(40)}`)
      .set(x.portal)
      .expect(200);
    expect(preview.body.upcomingAmount).toBeGreaterThan(0);
    expect(preview.body.depositReturnDays).toBe(15);
  });

  it('recuerda cómo dijo que pagaría una factura', async () => {
    const x = await setup('pcf-off');
    await admin.tenant.update({
      where: { id: x.tenantId },
      data: {
        offlineTransferEnabled: true,
        transferIban: 'ES9121000418450200051332',
        taxId: 'B12345674',
        billingLegalName: 'Trasteros Demo SL',
        billingAddress: 'C/ Mayor 1',
        billingPostalCode: '46920',
        billingCity: 'Mislata',
      },
    });
    await recurring(x.tenantId);
    const [draft] = await invoicesOf(x.contractId);
    await http().post(`/invoices/${draft!.id}/issue`).set(x.auth).expect(200);
    await http()
      .post(`/portal/me/invoices/${draft!.id}/offline-payment`)
      .set(x.portal)
      .send({ method: 'bank_transfer' })
      .expect((r) => expect([200, 201, 409]).toContain(r.status));
    const terms = await http().get('/portal/me/invoices').set(x.portal).expect(200);
    if (terms.body[0].generalTerms) {
      await http()
        .post(`/portal/me/contracts/${x.contractId}/general-terms`)
        .set(x.portal)
        .send({ generalTermsHash: terms.body[0].generalTerms.hash })
        .expect((r) => expect(r.status).toBeLessThan(300));
      await http()
        .post(`/portal/me/invoices/${draft!.id}/offline-payment`)
        .set(x.portal)
        .send({ method: 'bank_transfer' })
        .expect((r) => expect(r.status).toBeLessThan(300));
    }
    const list = await http().get('/portal/me/invoices').set(x.portal).expect(200);
    expect(list.body[0].offlineChoice).toMatchObject({
      method: 'bank_transfer',
      transfer: { iban: 'ES91 2100 0418 4502 0005 1332' },
    });
  });

  it('no deja mirar ni tocar el contrato de otro', async () => {
    const a = await setup('pcf-a');
    const b = await setup('pcf-b');
    const base = `/portal/me/contracts/${b.contractId}`;
    await http().get(`${base}/detail`).set(a.portal).expect(404);
    await http().post(`${base}/advance`).set(a.portal).send({ months: 3 }).expect(404);
    await http()
      .get('/portal/me/payments/' + b.contractId + '/receipt')
      .set(a.portal)
      .expect(404);
  });
});
