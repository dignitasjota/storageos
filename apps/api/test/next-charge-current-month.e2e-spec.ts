import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridDate, madridMonthStart, madridToday } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * «Próxima factura» con la misma regla que la facturación recurrente: un
 * contrato activado hoy que factura desde el día 1 del mes en curso tiene esa
 * factura pendiente (sale esta noche), no la del mes siguiente.
 */
describe('Próxima factura: el mes en curso si aún no está facturado (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;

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

  it('activado hoy en bloque: ficha, estado de cuenta y área de clientes dicen este mes', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await registerVerifiedUser(app, 'nextchargeimported');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 2,
      pricePerUnit: 50,
    });
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({
        customerType: 'individual',
        firstName: 'Migrada',
        lastName: 'Hoy',
        email: 'migrada-hoy@e2e.local',
        country: 'ES',
      })
      .expect(201);
    const create = async (unitId: string, extra: Record<string, unknown> = {}) =>
      (
        await http()
          .post('/contracts')
          .set(auth)
          .send({
            customerId: customer.body.id,
            unitId,
            startDate: '2024-03-15',
            priceMonthly: 50,
            depositAmount: 0,
            ...extra,
          })
          .expect(201)
      ).body.id as string;
    const monthly = await create(unitIds[0]!);
    const annual = await create(unitIds[1]!, { billingIntervalMonths: 12, prepayDiscountPct: 10 });

    const firstOfMonth = madridMonthStart().toISOString().slice(0, 10);
    const today = madridToday();
    await http()
      .post('/contracts/activate-imported')
      .set(auth)
      .send({ contractIds: [monthly, annual], billingStartsOn: firstOfMonth })
      .expect(200);

    // Ficha del contrato (sin IVA): este mes, que sale esta noche.
    const monthlyAccount = await http().get(`/contracts/${monthly}/account`).set(auth).expect(200);
    expect(monthlyAccount.body.nextInvoice).toEqual({ date: today, amount: 50 });
    // Prepago anual desde el día 1: el periodo de este mes, ya.
    const annualAccount = await http().get(`/contracts/${annual}/account`).set(auth).expect(200);
    expect(annualAccount.body.nextInvoice).toEqual({ date: today, amount: 540 });

    // Estado de cuenta del inquilino: los dos salen hoy.
    const account = await http()
      .get(`/customers/${customer.body.id}/account`)
      .set(auth)
      .expect(200);
    expect(account.body.nextCharge).toEqual({ date: today, amount: 590 });

    // Área de clientes, con IVA.
    const link = await http()
      .post(`/customers/${customer.body.id}/portal-link`)
      .set(auth)
      .expect(201);
    const token = new URL(link.body.url).searchParams.get('token');
    const session = await http().post('/portal/login/consume').send({ token }).expect(200);
    const pAuth = { Authorization: `Bearer ${session.body.accessToken}` };
    const portal = await http().get('/portal/me/account').set(pAuth).expect(200);
    expect(portal.body.nextCharge).toEqual({ date: today, amount: 713.9 });

    // Tras la recurrente de esta noche (el mes en curso, en hora de Madrid), la
    // próxima es la del mes siguiente.
    const monthEnd = new Date(
      Date.UTC(madridDate().getUTCFullYear(), madridDate().getUTCMonth() + 1, 0),
    )
      .toISOString()
      .slice(0, 10);
    await app.get(BillingJobsService).processGenerateRecurring({
      tenantId: owner.tenantId,
      periodStart: firstOfMonth,
      periodEnd: monthEnd,
    });
    expect(await db.invoice.count({ where: { contractId: monthly, kind: 'invoice' } })).toBe(1);
    const nextMonth = madridMonthStart(1).toISOString().slice(0, 10);
    const after = await http().get(`/contracts/${monthly}/account`).set(auth).expect(200);
    expect(after.body.nextInvoice).toEqual({ date: nextMonth, amount: 50 });
    // El anual queda cubierto doce meses: el siguiente, dentro de un año.
    const annualAfter = await http().get(`/contracts/${annual}/account`).set(auth).expect(200);
    expect(annualAfter.body.nextInvoice.date).toBe(madridMonthStart(12).toISOString().slice(0, 10));
    const portalAfter = await http().get('/portal/me/account').set(pAuth).expect(200);
    expect(portalAfter.body.nextCharge).toEqual({ date: nextMonth, amount: 60.5 });
  });

  it('alta normal hoy firmada en el panel: la parte de este mes o, con primer pago, el siguiente', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await registerVerifiedUser(app, 'nextchargenew');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: 1,
      pricePerUnit: 62,
    });
    const customer = await http()
      .post('/customers')
      .set(auth)
      .send({ customerType: 'individual', firstName: 'Nueva', lastName: 'Alta', country: 'ES' })
      .expect(201);
    const today = madridToday();
    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId: customer.body.id,
        unitId: unitIds[0],
        startDate: today,
        priceMonthly: 62,
        depositAmount: 0,
      })
      .expect(201);
    await http().post(`/contracts/${contract.body.id}/sign`).set(auth).send({}).expect(200);

    const first = await db.invoice.findFirst({
      where: { contractId: contract.body.id, kind: 'invoice', periodEnd: { not: null } },
      orderBy: { periodEnd: 'desc' },
      select: { periodEnd: true },
    });
    const res = await http().get(`/contracts/${contract.body.id}/account`).set(auth).expect(200);
    if (!first) {
      // Sin primera factura: la recurrente de esta noche factura del alta a fin de mes.
      const d = madridDate();
      const daysInMonth = new Date(
        Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
      ).getUTCDate();
      const left = daysInMonth - d.getUTCDate() + 1;
      expect(res.body.nextInvoice.date).toBe(today);
      expect(res.body.nextInvoice.amount).toBeCloseTo((62 * left) / daysInMonth, 2);
    } else {
      // Primer pago que ya cubre hasta fin de mes (o el mes siguiente): el mes después.
      const end = first.periodEnd!;
      const expected = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1));
      expect(res.body.nextInvoice).toEqual({
        date: expected.toISOString().slice(0, 10),
        amount: 62,
      });
    }
  });
});
