import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { findUnbilledPeriods } from '../src/common/recurring-billing';
import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Prisma } from '@storageos/database';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const ymd = (x: Date) => x.toISOString().slice(0, 10);

describe('Periodos anteriores sin facturar (e2e)', () => {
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

  async function setup(slug: string, count: number, startDate: string) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const { facilityId, unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: count,
    });
    const ids: string[] = [];
    for (const unitId of unitIds) {
      const customerId = await createCustomer(app, owner.accessToken);
      const c = await http()
        .post('/contracts')
        .set(auth)
        .send({ customerId, unitId, priceMonthly: 60, startDate })
        .expect(201);
      await http().post(`/contracts/${c.body.id}/sign`).set(auth).send({}).expect(200);
      ids.push(c.body.id);
    }
    // La primera factura al firmar depende del día: aquí se parte sin ninguna.
    await db.invoice.deleteMany({ where: { tenantId: owner.tenantId } });
    await db.contract.updateMany({
      where: { tenantId: owner.tenantId },
      data: { billingStartsOn: null },
    });
    return { ...owner, auth, facilityId, ids };
  }

  it('avisa del tramo atrasado sin facturarlo, y «Cierre del mes» lo genera sin solapes', async () => {
    const now = new Date();
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const prevEnd = new Date(month.getTime() - 86_400_000);
    const prevMonth = ymd(prevEnd).slice(0, 7);
    const start = `${prevMonth}-20`;
    const t = await setup('unbilled1', 1, start);
    const jobs = app.get(BillingJobsService);

    const run = await jobs.processGenerateRecurring({ tenantId: t.tenantId });
    expect(run.created).toBe(1);
    const periods = async () =>
      (
        await db.invoice.findMany({
          where: { tenantId: t.tenantId, deletedAt: null },
          orderBy: { periodStart: 'asc' },
        })
      ).map((i) => [ymd(i.periodStart!), ymd(i.periodEnd!)]);
    // Solo el mes en curso: lo anterior no se factura solo.
    expect(await periods()).toHaveLength(1);
    expect((await periods())[0]![0]).toBe(ymd(month));

    // El aviso sale una vez, aunque el proceso corra cada noche.
    await jobs.processGenerateRecurring({ tenantId: t.tenantId });
    const notices = await db.notification.findMany({
      where: { tenantId: t.tenantId, type: 'invoice.unbilled_period' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.link).toBe(`/invoices/month-close?month=${prevMonth}`);

    const today = async (query = '') =>
      (await http().get(`/dashboard/today/extras${query}`).set(t.auth).expect(200)).body
        .unbilledPeriods;
    expect(await today()).toMatchObject({
      count: 1,
      items: [
        {
          kind: 'unbilled_period',
          refId: t.ids[0],
          href: `/invoices/month-close?month=${prevMonth}`,
        },
      ],
    });
    // Se puede apartar, como el resto de avisos.
    const snooze = await http()
      .post('/dashboard/today/snoozes')
      .set(t.auth)
      .send({ kind: 'unbilled_period', refId: t.ids[0], days: 7 })
      .expect(201);
    expect((await today()).count).toBe(0);
    await http().delete(`/dashboard/today/snoozes/${snooze.body.id}`).set(t.auth).expect(204);

    const generated = await http()
      .post('/invoices/month-close/generate')
      .set(t.auth)
      .send({ month: prevMonth })
      .expect(200);
    expect(generated.body.created).toBe(1);
    expect(await periods()).toEqual([
      [start, ymd(prevEnd)],
      [ymd(month), expect.any(String)],
    ]);
    expect((await today()).count).toBe(0);
  });

  it('no señala lo que ya está cubierto ni lo que no toca facturar', async () => {
    const t = await setup('unbilled2', 1, '2026-09-10');
    const id = t.ids[0]!;
    const today = d('2026-11-05');
    const found = async () =>
      (await findUnbilledPeriods(db, t.tenantId, today)).map((p) => [ymd(p.from), ymd(p.to)]);
    const base = {
      startDate: d('2026-09-10'),
      signedAt: d('2026-09-10'),
      billingStartsOn: null,
      billingIntervalMonths: 1,
      firstPaymentDeadline: null,
      preOpening: false,
      preOpeningStartedAt: null,
      endDate: null,
      status: 'active',
    } satisfies Prisma.ContractUncheckedUpdateInput;
    const set = (data: Prisma.ContractUncheckedUpdateInput) =>
      db.contract.update({ where: { id }, data: { ...base, ...data } });
    const both = [
      ['2026-09-10', '2026-09-30'],
      ['2026-10-01', '2026-10-31'],
    ];

    await set({});
    expect(await found()).toEqual(both);
    // Baja a mitad de mes: solo hasta ese día.
    await set({ status: 'ending', endDate: d('2026-10-12') });
    expect(await found()).toEqual([both[0], ['2026-10-01', '2026-10-12']]);
    // Migrado (o con el primer pago de varios meses): desde `billingStartsOn`.
    await set({ billingStartsOn: d('2026-10-15') });
    expect(await found()).toEqual([['2026-10-15', '2026-10-31']]);
    await set({ billingStartsOn: d('2026-11-01') });
    expect(await found()).toEqual([]);
    // Prepago: su siguiente periodo sale solo.
    await set({ billingIntervalMonths: 6 });
    expect(await found()).toEqual([]);
    // Reserva sin pagar y reserva de un local por abrir.
    await set({ firstPaymentDeadline: d('2026-11-20') });
    expect(await found()).toEqual([]);
    await set({ preOpening: true });
    expect(await found()).toEqual([]);
    // Contrato antiguo dado de alta ahora: lo de antes se facturó fuera.
    await set({ startDate: d('2024-03-01'), signedAt: d('2026-11-04') });
    expect(await found()).toEqual([]);
    // Antiguo de la casa que se quedó sin factura.
    await set({ startDate: d('2024-03-01'), signedAt: d('2024-03-01') });
    expect(await found()).toEqual([['2026-09-01', '2026-09-30'], both[1]]);

    // Con factura de esos días, también si se canceló, no hay nada que señalar.
    await set({});
    const invoice = await http()
      .post('/invoices')
      .set(t.auth)
      .send({
        invoiceType: 'F1',
        customerId: (await db.contract.findUniqueOrThrow({ where: { id } })).customerId,
        contractId: id,
        periodStart: '2026-09-10',
        periodEnd: '2026-10-31',
        items: [{ description: 'Alquiler', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    expect(await found()).toEqual([]);
    await http()
      .post(`/invoices/${invoice.body.id}/cancel`)
      .set(t.auth)
      .send({ reason: 'Meses acordados sin cobrar' })
      .expect(200);
    expect(await found()).toEqual([]);
    expect(await findUnbilledPeriods(db, t.tenantId, today, { facilityId: { in: [] } })).toEqual(
      [],
    );
  });
});
