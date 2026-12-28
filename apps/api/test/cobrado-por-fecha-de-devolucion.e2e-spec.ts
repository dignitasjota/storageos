import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AiToolsService } from '../src/modules/ai/ai-tools.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday, madridYearMonth } from './helpers/madrid-date';
import { scopedUser } from './helpers/scoped-user';
import { cleanupTestTenants, setTenantFeatureOverride } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Permission } from '@storageos/shared';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

/**
 * Una devolución cuenta el día en que se devuelve, en todas las pantallas; el
 * mes del cobro no cambia.
 */
describe('Cobrado por la fecha de la devolución (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaClient;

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

  const m2 = madridYearMonth(-2);
  const m1 = madridYearMonth(-1);
  const m0 = madridYearMonth(0);
  const mid = (month: string) => new Date(`${month}-15T10:00:00Z`);
  const lastDay = (month: string) => {
    const [y, m] = month.split('-').map(Number) as [number, number];
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  };

  it('la misma cifra en todas las pantallas, mes a mes', async () => {
    const user = await registerVerifiedUser(app, 'refdate');
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    const http = () => request(app.getHttpServer());
    await ensureDefaultSeries(app, user.accessToken);
    await setTenantFeatureOverride(user.slug, 'multi_owner', true);
    const tenant = await admin.tenant.findUniqueOrThrow({ where: { slug: user.slug } });
    const { facilityId, unitIds } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    const owner = await http()
      .post('/owners')
      .set(auth)
      .send({
        legalName: 'Rentas Ruiz SL',
        taxId: 'B12345674',
        feeType: 'percentage',
        feeValue: 10,
      })
      .expect(201);
    await http()
      .patch(`/facilities/${facilityId}`)
      .set(auth)
      .send({ ownerId: owner.body.id })
      .expect(200);
    const customerId = await createCustomer(app, user.accessToken);
    const contract = await http()
      .post('/contracts')
      .set(auth)
      .send({
        customerId,
        unitId: unitIds[0],
        startDate: madridToday(),
        priceMonthly: 100,
        depositAmount: 0,
        billingIntervalMonths: 12,
        prepayDiscountPct: 10,
      })
      .expect(201);
    await http()
      .post(`/contracts/${contract.body.id}/sign`)
      .set(auth)
      .send({ signatureType: 'manual' })
      .expect(200);

    const paidInvoice = async () => {
      const draft = await http()
        .post('/invoices')
        .set(auth)
        .send({
          customerId,
          contractId: contract.body.id,
          items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
        })
        .expect(201);
      await http().post(`/invoices/${draft.body.id}/issue`).set(auth).expect(200);
      await http()
        .post(`/invoices/${draft.body.id}/mark-paid`)
        .set(auth)
        .send({ amount: 121, methodType: 'bank_transfer' })
        .expect(200);
      return draft.body.id as string;
    };
    const paymentOf = (invoiceId: string) =>
      admin.payment.findFirstOrThrow({ where: { invoiceId, methodType: 'bank_transfer' } });
    const backdate = async (invoiceId: string, month: string) =>
      admin.payment.update({
        where: { id: (await paymentOf(invoiceId)).id },
        data: { paidAt: mid(month) },
      });

    // A: cobrada hace dos meses, con dos devoluciones parciales en meses distintos.
    const a = await paidInvoice();
    await backdate(a, m2);
    await http().post(`/invoices/${a}/refund`).set(auth).send({ amount: 21 }).expect(200);
    const first = await admin.invoiceRefund.findFirstOrThrow({ where: { invoiceId: a } });
    await admin.invoiceRefund.update({ where: { id: first.id }, data: { createdAt: mid(m1) } });
    await http().post(`/invoices/${a}/refund`).set(auth).send({ amount: 30 }).expect(200);

    // B: cobrada hace dos meses; el banco la devuelve el mes pasado.
    const b = await paidInvoice();
    await backdate(b, m2);
    await admin.payment.update({
      where: { id: (await paymentOf(b)).id },
      data: { status: 'failed', returnedAt: mid(m1) },
    });

    // C: un saldo del sistema anterior cobrado este mes.
    const c = await paidInvoice();
    await admin.invoice.update({ where: { id: c }, data: { kind: 'legacy_balance' } });

    // Mes a mes: hace dos meses 242; el pasado -142 (-21 y -121); este 91 (121 - 30).
    const expected: Record<string, number> = { [m2]: 242, [m1]: -142, [m0]: 91 };

    const series = await http()
      .get('/analytics/monthly-revenue')
      .query({ from: m2, to: m0, ownerId: 'all' })
      .set(auth)
      .expect(200);
    expect(
      Object.fromEntries(
        series.body.points.map((p: { yearMonth: string; collected: number }) => [
          p.yearMonth,
          p.collected,
        ]),
      ),
    ).toEqual(expected);

    for (const month of [m2, m1, m0]) {
      const page = await http().get('/collections-month').query({ month }).set(auth).expect(200);
      expect([month, page.body.collected.amount]).toEqual([month, expected[month]]);

      const report = await http()
        .post('/reports/preview')
        .set(auth)
        .send({ generator: 'collections_month', params: { month } })
        .expect(200);
      expect(report.body.summary).toContainEqual({
        label: 'Total cobrado (sin fianzas)',
        value: expect.stringContaining(
          expected[month]!.toFixed(2).replace('.', ','),
        ) as unknown as string,
      });

      // La cuenta de resultados no cuenta los saldos anteriores.
      const pnl = await http()
        .get('/expenses/profit-loss')
        .query({ from: `${month}-01`, to: lastDay(month) })
        .set(auth)
        .expect(200);
      expect([month, pnl.body.totals.collected]).toEqual([
        month,
        month === m0 ? -30 : expected[month],
      ]);

      const exported = await http()
        .get('/fiscal/accountant-export')
        .query({ from: `${month}-01`, to: lastDay(month), ownerId: owner.body.id })
        .set(auth)
        .expect(200);
      const net = (exported.body.payments as { amount: number }[]).reduce(
        (s, p) => s + p.amount,
        0,
      );
      expect([month, Math.round(net * 100) / 100]).toEqual([month, expected[month]]);
    }

    const dashboard = await http()
      .get('/dashboard/overview')
      .query({ period: 'last_month' })
      .set(auth)
      .expect(200);
    expect(dashboard.body.period.collected).toBe(-142);
    expect(dashboard.body.period.previous.collected).toBe(242);
    expect(dashboard.body.cash.collected).toBe(91);

    const tools = app.get(AiToolsService);
    const ctx = {
      tenantId: tenant.id,
      facilityScope: null,
      permissions: ['invoices:read', 'payments:read', 'analytics:read'] as Permission[],
    };
    const ai = JSON.parse(await tools.execute(ctx, 'get_monthly_revenue', { months: 3 })) as {
      months: { month: string; collected: number }[];
    };
    expect(Object.fromEntries(ai.months.map((m) => [m.month, m.collected]))).toEqual(expected);
    const collections = JSON.parse(
      await tools.execute(ctx, 'get_collections_month', { month: m1 }),
    ) as { collectedThisMonth: number };
    expect(collections.collectedThisMonth).toBe(-142);

    // Propietarios: cuota con el descuento por prepago y el mes pasado neto.
    const overview = await http().get('/owners/overview').set(auth).expect(200);
    expect(overview.body.owners[0]).toMatchObject({ mrr: 90, collectedLastMonth: -142 });
    const facilities = await http().get('/facilities/summary').set(auth).expect(200);
    const summary = (facilities.body as { facilityId: string; mrr: number }[]).find(
      (f) => f.facilityId === facilityId,
    );
    expect(summary?.mrr).toBe(90);

    const statement = async (month: string) => {
      const res = await http()
        .get(`/owners/${owner.body.id}/statements/preview`)
        .query({ from: `${month}-01`, to: lastDay(month) })
        .set(auth)
        .expect(200);
      return res.body as { collected: number; refunded: number };
    };
    expect(await statement(m2)).toMatchObject({ collected: 242, refunded: 0 });
    // La devolución parcial del mes pasado no se vuelve a descontar este mes.
    expect(await statement(m1)).toMatchObject({ collected: 0, refunded: 142 });
    expect(await statement(m0)).toMatchObject({ collected: 121, refunded: 30 });
  });

  it('quien solo ve unos locales no resta los gastos generales en el Resumen', async () => {
    const user = await registerVerifiedUser(app, 'refscope');
    const auth = { Authorization: `Bearer ${user.accessToken}` };
    const http = () => request(app.getHttpServer());
    const { facilityId } = await createFacilityWithUnits(app, user.accessToken, {
      unitsCount: 1,
      pricePerUnit: 100,
    });
    for (const [body, amount] of [
      [{ facilityId }, 10],
      [{}, 500],
    ] as const) {
      await http()
        .post('/expenses')
        .set(auth)
        .send({
          ...body,
          category: 'maintenance',
          description: 'Gasto',
          amount,
          expenseDate: madridToday(),
        })
        .expect(201);
    }
    const manager = await scopedUser(app, user, { role: 'manager', facilityIds: [facilityId] });
    const scoped = await http().get('/dashboard/overview').set(manager).expect(200);
    expect(scoped.body.result.expenses).toBe(10);
    const all = await http().get('/dashboard/overview').set(auth).expect(200);
    expect(all.body.result.expenses).toBe(510);
  });
});
