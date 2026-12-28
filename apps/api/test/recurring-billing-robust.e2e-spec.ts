import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';
import { BillingRecurringProcessor } from '../src/modules/billing/billing-recurring.processor';
import { InvoicesService } from '../src/modules/billing/invoices.service';
import { ReferralsService } from '../src/modules/referrals/referrals.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const JUNE = { periodStart: '2026-06-01', periodEnd: '2026-06-30' };

describe('Facturación mensual: fallos aislados y sin duplicados (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let jobs: BillingJobsService;
  let invoices: InvoicesService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    jobs = app.get(BillingJobsService);
    invoices = app.get(InvoicesService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
    await cleanupTestTenants();
  });

  /** Negocio con N contratos en vigor desde mayo de 2026, ya sin nada anterior por facturar. */
  async function setup(slug: string, count: number) {
    const owner = await registerVerifiedUser(app, slug);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const { unitIds } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount: count,
    });
    const contracts: { id: string; number: string }[] = [];
    for (const unitId of unitIds) {
      const customerId = await createCustomer(app, owner.accessToken);
      const c = await http()
        .post('/contracts')
        .set(auth)
        .send({ customerId, unitId, priceMonthly: 50, startDate: '2026-05-01' })
        .expect(201);
      await http().post(`/contracts/${c.body.id}/sign`).set(auth).send({}).expect(200);
      contracts.push({ id: c.body.id, number: c.body.contractNumber });
    }
    // Lo que se factura al firmar no cuenta aquí.
    await db.invoice.deleteMany({ where: { tenantId: owner.tenantId } });
    await db.contract.updateMany({
      where: { tenantId: owner.tenantId },
      data: { billingStartsOn: null },
    });
    return { ...owner, auth, contracts };
  }

  const billed = (tenantId: string) =>
    db.invoice.findMany({
      where: { tenantId, deletedAt: null },
      select: { contractId: true, status: true, total: true, periodStart: true },
    });

  /** Hace fallar la creación de la factura de un contrato. */
  function failFor(contractId: string, times = Infinity) {
    const real = invoices.create.bind(invoices);
    let left = times;
    return jest.spyOn(invoices, 'create').mockImplementation((args) => {
      if (args.input.contractId === contractId && left > 0) {
        left -= 1;
        return Promise.reject(new Error('column "x" does not exist'));
      }
      return real(args);
    });
  }

  it('un contrato que falla no deja sin factura a los demás y se avisa una vez', async () => {
    const t = await setup('recrob1', 3);
    const [a, bad, c] = t.contracts;
    failFor(bad!.id);

    const run = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(run.created).toBe(2);
    expect(run.failed).toEqual([
      expect.objectContaining({
        contractId: bad!.id,
        contractNumber: bad!.number,
        // El detalle técnico no sale en el aviso.
        reason: 'error inesperado al prepararla',
      }),
    ]);
    expect((await billed(t.tenantId)).map((i) => i.contractId).sort()).toEqual(
      [a!.id, c!.id].sort(),
    );

    // La noche siguiente falla igual: ni se duplica nada ni se repite el aviso.
    const again = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(again.created).toBe(0);
    const notices = await db.notification.findMany({
      where: { tenantId: t.tenantId, type: 'invoice.recurring_failed' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain(bad!.number);
    expect(notices[0]!.link).toBe('/invoices/month-close?month=2026-06');
    expect(notices[0]!.facilityId).not.toBeNull();

    // Corregido, sale en la siguiente pasada.
    jest.restoreAllMocks();
    const fixed = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(fixed).toMatchObject({ created: 1, failed: [] });
  });

  it('el trabajo se reintenta y solo avisa en el último intento', async () => {
    const t = await setup('recrob2', 2);
    failFor(t.contracts[0]!.id);
    const processor = app.get(BillingRecurringProcessor);
    const attempt = (attemptsMade: number) =>
      processor.process({
        name: 'generate-recurring',
        data: { tenantId: t.tenantId, ...JUNE },
        attemptsMade,
        opts: { attempts: 3 },
      } as never);
    const notices = () =>
      db.notification.count({
        where: { tenantId: t.tenantId, type: 'invoice.recurring_failed' },
      });

    await expect(attempt(0)).rejects.toThrow(/1 contratos sin factura/);
    expect(await notices()).toBe(0);
    await expect(attempt(2)).rejects.toThrow(/1 contratos sin factura/);
    expect(await notices()).toBe(1);
    expect(await billed(t.tenantId)).toHaveLength(1);
  });

  it('«Cierre del mes» enseña qué contratos se quedan sin factura', async () => {
    const t = await setup('recrob3', 2);
    failFor(t.contracts[0]!.id);
    const res = await http()
      .post('/invoices/month-close/generate')
      .set(t.auth)
      .send({ month: '2026-06' })
      .expect(200);
    expect(res.body).toMatchObject({
      created: 1,
      failed: [{ contractId: t.contracts[0]!.id, contractNumber: t.contracts[0]!.number }],
      notIssued: [],
    });
    expect(
      await db.notification.count({
        where: { tenantId: t.tenantId, type: 'invoice.recurring_failed' },
      }),
    ).toBe(0);
  });

  it('dos ejecuciones a la vez: una factura por contrato y un solo mes gratis gastado', async () => {
    const t = await setup('recrob4', 3);
    await db.contract.update({
      where: { id: t.contracts[0]!.id },
      data: { freeMonthsRemaining: 2 },
    });
    await db.contract.update({
      where: { id: t.contracts[1]!.id },
      data: { pendingCreditAmount: 10, pendingCreditReason: 'señal' },
    });
    const runs = await Promise.all(
      [1, 2, 3].map(() => jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE })),
    );
    expect(runs.reduce((n, r) => n + r.created, 0)).toBe(3);
    expect(runs.flatMap((r) => r.failed)).toEqual([]);
    const rows = await billed(t.tenantId);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.contractId)).size).toBe(3);

    const free = await db.contract.findUniqueOrThrow({ where: { id: t.contracts[0]!.id } });
    expect(free.freeMonthsRemaining).toBe(1);
    // El saldo a favor o se ha descontado o sigue entero: nunca se pierde.
    const credit = await db.contract.findUniqueOrThrow({ where: { id: t.contracts[1]!.id } });
    const total = Number(rows.find((r) => r.contractId === credit.id)!.total);
    expect([
      [48.4, 0],
      [60.5, 10],
    ]).toContainEqual([total, Number(credit.pendingCreditAmount)]);
  });

  it('si la factura no se crea, ni el mes gratis ni el saldo se pierden', async () => {
    const t = await setup('recrob5', 1);
    const id = t.contracts[0]!.id;
    await db.contract.update({
      where: { id },
      data: { pendingCreditAmount: 10, pendingCreditReason: 'señal' },
    });
    failFor(id);
    await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    const after = await db.contract.findUniqueOrThrow({ where: { id } });
    expect(Number(after.pendingCreditAmount)).toBe(10);
    expect(after.pendingCreditReason).toBe('señal');
  });

  it('el contrato se lee justo antes de facturarlo: cambios y bajas durante el lote', async () => {
    const t = await setup('recrob6', 3);
    const [first, cancelled, repriced] = t.contracts;
    // Mientras se factura el primero, se cancela el segundo y cambia la cuota del tercero.
    const real = invoices.create.bind(invoices);
    jest.spyOn(invoices, 'create').mockImplementation(async (args) => {
      if (args.input.contractId === first!.id) {
        await db.contract.update({ where: { id: cancelled!.id }, data: { status: 'cancelled' } });
        await db.contract.update({ where: { id: repriced!.id }, data: { priceMonthly: 80 } });
      }
      return real(args);
    });
    const run = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(run).toMatchObject({ created: 2, failed: [] });
    const rows = await billed(t.tenantId);
    expect(rows.some((r) => r.contractId === cancelled!.id)).toBe(false);
    expect(Number(rows.find((r) => r.contractId === repriced!.id)!.total)).toBe(96.8);
  });

  it('un cambio en el último momento, con la cuota ya calculada, también se respeta', async () => {
    const t = await setup('recrob7', 2);
    const [repriced, cancelled] = t.contracts;
    // Se cuela entre la lectura del contrato y la creación de su factura.
    const referrals = app.get(ReferralsService);
    const real = referrals.claimRewardsForInvoice.bind(referrals);
    let calls = 0;
    jest.spyOn(referrals, 'claimRewardsForInvoice').mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 1) {
        await db.contract.update({ where: { id: repriced!.id }, data: { priceMonthly: 80 } });
      }
      if (calls === 3) {
        await db.contract.update({ where: { id: cancelled!.id }, data: { status: 'cancelled' } });
      }
      return real(...args);
    });
    const run = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(run).toMatchObject({ created: 1, failed: [] });
    const rows = await billed(t.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.contractId).toBe(repriced!.id);
    expect(Number(rows[0]!.total)).toBe(96.8);
  });

  it('la emisión automática que falla deja el borrador y lo avisa', async () => {
    const t = await setup('recrob8', 2);
    await db.tenant.update({ where: { id: t.tenantId }, data: { autoIssueRecurring: true } });
    const real = invoices.issue.bind(invoices);
    let calls = 0;
    jest.spyOn(invoices, 'issue').mockImplementation((args) => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('boom')) : real(args);
    });
    const run = await jobs.processGenerateRecurring({ tenantId: t.tenantId, ...JUNE });
    expect(run).toMatchObject({ created: 2, failed: [] });
    expect(run.notIssued).toHaveLength(1);
    expect((await billed(t.tenantId)).map((i) => i.status).sort()).toEqual(['draft', 'issued']);
    const notices = await db.notification.findMany({
      where: { tenantId: t.tenantId, type: 'invoice.recurring_not_issued' },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toContain(run.notIssued[0]!.contractNumber);
  });
});
