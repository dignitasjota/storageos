import request from 'supertest';

import { InvoicesService } from '../src/modules/billing/invoices.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { createDraftInvoice, ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { madridToday } from './helpers/madrid-date';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fianzas y caja con operaciones a la vez: una fianza se cobra una sola vez, un
 * expediente se liquida entero o no se liquida, y el arqueo guardado cuadra
 * siempre con los movimientos de efectivo de ese día.
 */
describe('Fianzas y caja: operaciones simultáneas (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let invoices: InvoicesService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    invoices = app.get(InvoicesService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  async function setup(prefix: string, unitsCount = 1) {
    const owner = await registerVerifiedUser(app, prefix);
    await setTenantPlan(owner.slug, 'starter');
    await ensureDefaultSeries(app, owner.accessToken);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const { unitIds, facilityId } = await createFacilityWithUnits(app, owner.accessToken, {
      unitsCount,
    });
    const customerId = await createCustomer(app, owner.accessToken);
    const tenant = await admin.tenant.findFirstOrThrow({ where: { slug: owner.slug } });
    return { owner, auth, unitIds, facilityId, customerId, tenantId: tenant.id };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  /** Contrato firmado en el panel, con fianza y sin justificante todavía. */
  async function signedContract(ctx: Ctx, unitId: string, depositAmount = 100): Promise<string> {
    const contract = await http()
      .post('/contracts')
      .set(ctx.auth)
      .send({
        customerId: ctx.customerId,
        unitId,
        startDate: '2026-01-01',
        priceMonthly: 60,
        depositAmount,
      })
      .expect(201);
    const id = contract.body.id as string;
    await http().post(`/contracts/${id}/sign`).set(ctx.auth).send({}).expect(200);
    return id;
  }

  async function overdueInvoice(ctx: Ctx, contractId: string, daysAgo: number): Promise<string> {
    const inv = await http()
      .post('/invoices')
      .set(ctx.auth)
      .send({
        customerId: ctx.customerId,
        contractId,
        items: [{ description: 'Cuota', quantity: 1, unitPrice: 100, taxRate: 21 }],
      })
      .expect(201);
    const id = inv.body.id as string;
    await http().post(`/invoices/${id}/issue`).set(ctx.auth).expect(200);
    await admin.invoice.update({
      where: { id },
      data: { dueDate: new Date(Date.now() - daysAgo * DAY), status: 'overdue' },
    });
    return id;
  }

  const receiptsOf = (contractId: string) =>
    admin.invoice.findMany({
      where: { contractId, kind: 'deposit_receipt' },
      include: { payments: true },
    });

  const summary = async (ctx: Ctx, facilityId?: string) =>
    (
      await http()
        .get(`/cash/summary${facilityId ? `?facilityId=${facilityId}` : ''}`)
        .set(ctx.auth)
        .expect(200)
    ).body as {
      expectedCash: number;
      closure: { expectedCash: number; breakdown: { cashIn: number } } | null;
    };

  /** Un cobro en efectivo que ya ha pasado sus comprobaciones y tarda en confirmarse. */
  function slowCashPayment(ctx: Ctx, invoiceId: string, ms: number) {
    let registered!: () => void;
    const inFlight = new Promise<void>((r) => (registered = r));
    const done = invoices.registerManualPayment({
      tenantId: ctx.tenantId,
      userId: null,
      invoiceId,
      input: { amount: 121, methodType: 'cash' },
      meta: {},
      onRegistered: async () => {
        registered();
        await sleep(ms);
      },
    });
    return { inFlight: Promise.race([inFlight, done.then(() => undefined)]), done };
  }

  // --- Cobro de la fianza en el local -------------------------------------

  it('dos cobros de la misma fianza a la vez: un justificante, un cobro y un 409', async () => {
    const ctx = await setup('dcc-dep', 4);
    for (const unitId of ctx.unitIds) {
      const contractId = await signedContract(ctx, unitId);
      const collect = () =>
        http()
          .post(`/contracts/${contractId}/deposit/collect`)
          .set(ctx.auth)
          .send({ methodType: 'cash' });
      const rs = await Promise.all([collect(), collect()]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(rs.find((r) => r.status === 409)!.body.code).toBe('deposit_already_collected');

      const receipts = await receiptsOf(contractId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.payments).toHaveLength(1);
      expect(receipts[0]!.status).toBe('paid');
    }
    // La caja cuenta cada fianza una vez.
    expect((await summary(ctx)).expectedCash).toBe(400);
  });

  it('dos cobros a la vez con el justificante ya creado: uno entra y el otro recibe 409', async () => {
    const ctx = await setup('dcc-dep2');
    const contractId = await signedContract(ctx, ctx.unitIds[0]!);
    await invoices.createDepositReceipt({
      tenantId: ctx.tenantId,
      userId: null,
      contractId,
      customerId: ctx.customerId,
      contractNumber: 'X-1',
      amount: 100,
      dueDate: null,
      bundledWithInvoiceId: null,
    });
    const collect = (methodType: string) =>
      http().post(`/contracts/${contractId}/deposit/collect`).set(ctx.auth).send({ methodType });
    const rs = await Promise.all([collect('cash'), collect('card')]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)!.body.code).toBe('deposit_already_collected');
    const receipts = await receiptsOf(contractId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.payments).toHaveLength(1);
  });

  it('un justificante anulado no impide crear otro', async () => {
    const ctx = await setup('dcc-dep3');
    const contractId = await signedContract(ctx, ctx.unitIds[0]!);
    const args = {
      tenantId: ctx.tenantId,
      userId: null,
      contractId,
      customerId: ctx.customerId,
      contractNumber: 'Y-1',
      amount: 100,
      dueDate: null,
      bundledWithInvoiceId: null,
    };
    const first = await invoices.createDepositReceipt(args);
    expect((await invoices.createDepositReceipt(args)).id).toBe(first.id);
    await admin.invoice.update({ where: { id: first.id }, data: { status: 'cancelled' } });
    const next = await invoices.createDepositReceipt(args);
    expect(next.id).not.toBe(first.id);
  });

  // --- Liquidación de un expediente ---------------------------------------

  /** Expediente listo para completar la disposición. */
  async function caseInDisposal(ctx: Ctx, contractId: string): Promise<string> {
    const open = await http().post('/collections').set(ctx.auth).send({ contractId }).expect(201);
    const caseId = open.body.id as string;
    await admin.delinquencyCase.update({ where: { id: caseId }, data: { status: 'disposal' } });
    await admin.delinquencyCaseFile.create({
      data: {
        tenantId: ctx.tenantId,
        caseId,
        kind: 'disposal_act',
        objectKey: `${ctx.tenantId}/collections/${caseId}/disposal_act/x.jpg`,
        contentType: 'image/jpeg',
      },
    });
    return caseId;
  }

  const complete = (ctx: Ctx, caseId: string, proceedsCents: number) =>
    http()
      .post(`/collections/${caseId}/complete-disposal`)
      .set(ctx.auth)
      .send({ proceedsCents, applyDeposit: true });

  it('si falla un cobro a mitad no queda nada a medias y se puede repetir', async () => {
    const ctx = await setup('dcc-fail');
    const contractId = await signedContract(ctx, ctx.unitIds[0]!, 200);
    await http()
      .post(`/contracts/${contractId}/deposit/collect`)
      .set(ctx.auth)
      .send({ methodType: 'card' })
      .expect(200);
    const older = await overdueInvoice(ctx, contractId, 60);
    const newer = await overdueInvoice(ctx, contractId, 30);
    const caseId = await caseInDisposal(ctx, contractId);

    const real = invoices.registerManualPayment.bind(invoices);
    let calls = 0;
    const spy = jest.spyOn(invoices, 'registerManualPayment').mockImplementation(async (args) => {
      calls += 1;
      if (calls === 2) throw new Error('fallo simulado');
      return real(args);
    });
    const failed = await complete(ctx, caseId, 1000);
    expect(failed.status).toBe(500);
    spy.mockRestore();

    // Todo sigue como estaba: expediente, fianza y facturas.
    const row = await admin.delinquencyCase.findUniqueOrThrow({ where: { id: caseId } });
    expect(row.status).toBe('disposal');
    expect(row.closedAt).toBeNull();
    const held = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(held.depositStatus).toBe('held');
    expect(held.depositSettledAt).toBeNull();
    for (const id of [older, newer]) {
      const inv = await admin.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: true },
      });
      expect(Number(inv.amountPaid)).toBe(0);
      expect(inv.payments).toHaveLength(0);
    }

    // El reintento aplica la fianza entera (200) y lo obtenido (10) por antigüedad.
    const done = await complete(ctx, caseId, 1000).expect(200);
    expect(done.body.status).toBe('closed_disposed');
    const paid = await admin.invoice.findMany({
      where: { id: { in: [older, newer] } },
      select: { id: true, amountPaid: true, status: true },
    });
    expect(Number(paid.find((i) => i.id === older)!.amountPaid)).toBe(121);
    expect(paid.find((i) => i.id === older)!.status).toBe('paid');
    expect(Number(paid.find((i) => i.id === newer)!.amountPaid)).toBe(89);
    const settled = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    // Se la queda entera el negocio: nada devuelto.
    expect(settled.depositStatus).toBe('partially_returned');
    expect(Number(settled.depositReturnedAmount)).toBe(0);
    expect(
      await admin.delinquencyCaseEvent.count({ where: { caseId, eventType: 'disposal_done' } }),
    ).toBe(1);
  });

  it('sin deuda que cubrir, la fianza entera queda «devuelta» y sin motivo de retención', async () => {
    const ctx = await setup('dcc-nodebt');
    const contractId = await signedContract(ctx, ctx.unitIds[0]!);
    await http()
      .post(`/contracts/${contractId}/deposit/collect`)
      .set(ctx.auth)
      .send({ methodType: 'card' })
      .expect(200);
    const invoiceId = await overdueInvoice(ctx, contractId, 30);
    const caseId = await caseInDisposal(ctx, contractId);
    // Anulada mientras tanto: ya no debe nada.
    await admin.invoice.update({ where: { id: invoiceId }, data: { status: 'cancelled' } });
    await complete(ctx, caseId, 0).expect(200);
    const c = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
    expect(c.depositStatus).toBe('returned');
    expect(Number(c.depositReturnedAmount)).toBe(100);
    expect(c.depositRetentionReason).toBeNull();
  });

  it('dos liquidaciones a la vez, y una fianza liquidada a la vez desde el contrato', async () => {
    const ctx = await setup('dcc-settle', 3);
    for (const unitId of ctx.unitIds) {
      const contractId = await signedContract(ctx, unitId);
      await http()
        .post(`/contracts/${contractId}/deposit/collect`)
        .set(ctx.auth)
        .send({ methodType: 'card' })
        .expect(200);
      const invoiceId = await overdueInvoice(ctx, contractId, 30);
      const caseId = await caseInDisposal(ctx, contractId);
      const [a, b, direct] = await Promise.all([
        complete(ctx, caseId, 500),
        complete(ctx, caseId, 500),
        http()
          .post(`/contracts/${contractId}/settle-deposit`)
          .set(ctx.auth)
          .send({ returnedAmount: 100, returnMethod: 'bank_transfer' }),
      ]);
      const both = [a.status, b.status].sort();
      expect(both[0]).toBe(200);
      expect([400, 409]).toContain(both[1]);

      const inv = await admin.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        include: { payments: true },
      });
      const c = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });
      // La fianza se devolvió o se aplicó a la deuda, nunca las dos cosas.
      if (direct.status === 200) {
        expect(Number(inv.amountPaid)).toBe(5);
        expect(Number(c.depositReturnedAmount)).toBe(100);
      } else {
        expect([400, 409]).toContain(direct.status);
        expect(Number(inv.amountPaid)).toBe(105);
        expect(Number(c.depositReturnedAmount)).toBe(0);
      }
      const sum = inv.payments.reduce((n, p) => n + Number(p.amount), 0);
      expect(sum).toBe(Number(inv.amountPaid));
    }
  });

  // --- Cierre de caja -------------------------------------------------------

  it('un cobro en efectivo a medias mientras se cierra la caja entra en el arqueo', async () => {
    const ctx = await setup('dcc-cash');
    const id = await createDraftInvoice(app, ctx.owner.accessToken, ctx.customerId, {
      unitPrice: 100,
    });
    await http().post(`/invoices/${id}/issue`).set(ctx.auth).expect(200);

    const payment = slowCashPayment(ctx, id, 700);
    await payment.inFlight;
    const closed = await http()
      .post('/cash/close')
      .set(ctx.auth)
      .send({ date: madridToday(), countedCash: 121 })
      .expect(201);
    await payment.done;
    expect(closed.body.expectedCash).toBe(121);
    expect(closed.body.difference).toBe(0);
    const s = await summary(ctx);
    expect(s.expectedCash).toBe(121);
    expect(s.closure!.breakdown.cashIn).toBe(121);
  });

  it('muchos cobros, movimientos y dos cierres a la vez: el arqueo guardado cuadra con el día', async () => {
    const ctx = await setup('dcc-storm');
    for (let round = 0; round < 4; round++) {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const id = await createDraftInvoice(app, ctx.owner.accessToken, ctx.customerId, {
          unitPrice: 10,
        });
        await http().post(`/invoices/${id}/issue`).set(ctx.auth).expect(200);
        ids.push(id);
      }
      const close = () =>
        http().post('/cash/close').set(ctx.auth).send({ date: madridToday(), countedCash: 0 });
      const [c1, c2, ...rest] = await Promise.all([
        close(),
        close(),
        ...ids.map((id) =>
          http()
            .post(`/invoices/${id}/mark-paid`)
            .set(ctx.auth)
            .send({ amount: 12.1, methodType: 'cash' }),
        ),
        http()
          .post('/cash/movements')
          .set(ctx.auth)
          .send({ date: madridToday(), kind: 'change_in', amount: 20 }),
      ]);
      expect([c1!.status, c2!.status].sort()).toEqual([201, 409]);
      for (const r of rest) {
        if (r.status >= 400) {
          expect(r.status).toBe(409);
          expect(r.body.code).toBe('cash_day_closed');
        }
      }
      const s = await summary(ctx);
      expect(s.closure!.expectedCash).toBe(s.expectedCash);
      const winner = [c1!, c2!].find((r) => r.status === 201)!;
      await http()
        .post(`/cash/closures/${winner.body.id as string}/reopen`)
        .set(ctx.auth)
        .send({ reason: 'Otra ronda' })
        .expect(200);
    }
  });

  it('deshacer un cobro en efectivo mientras se cierra la caja: o se deshace o recibe 409', async () => {
    const ctx = await setup('dcc-undo');
    for (let round = 0; round < 4; round++) {
      const id = await createDraftInvoice(app, ctx.owner.accessToken, ctx.customerId, {
        unitPrice: 100,
      });
      await http().post(`/invoices/${id}/issue`).set(ctx.auth).expect(200);
      await http()
        .post(`/invoices/${id}/mark-paid`)
        .set(ctx.auth)
        .send({ amount: 121, methodType: 'cash' })
        .expect(200);
      const p = await admin.payment.findFirstOrThrow({ where: { invoiceId: id } });
      const [closed, undone] = await Promise.all([
        http().post('/cash/close').set(ctx.auth).send({ date: madridToday(), countedCash: 0 }),
        round % 2 === 0
          ? http()
              .post(`/invoices/${id}/payments/${p.id}/undo`)
              .set(ctx.auth)
              .send({ reason: 'Error de tecleo' })
          : http()
              .patch(`/invoices/${id}/payments/${p.id}`)
              .set(ctx.auth)
              .send({ methodType: 'card' }),
      ]);
      expect(closed.status).toBe(201);
      if (undone.status >= 400) expect(undone.body.code).toBe('cash_day_closed');
      const s = await summary(ctx);
      expect(s.closure!.expectedCash).toBe(s.expectedCash);
      await http()
        .post(`/cash/closures/${closed.body.id as string}/reopen`)
        .set(ctx.auth)
        .send({ reason: 'Otra ronda' })
        .expect(200);
    }
  });

  it('la caja de un local y la global: el cobro en curso de ese local entra en las dos', async () => {
    const ctx = await setup('dcc-fac');
    const contractId = await signedContract(ctx, ctx.unitIds[0]!);
    const invoiceId = await overdueInvoice(ctx, contractId, 1);
    const payment = slowCashPayment(ctx, invoiceId, 500);
    await payment.inFlight;
    const [local, global] = await Promise.all([
      http()
        .post('/cash/close')
        .set(ctx.auth)
        .send({ date: madridToday(), countedCash: 121, facilityId: ctx.facilityId }),
      http().post('/cash/close').set(ctx.auth).send({ date: madridToday(), countedCash: 121 }),
    ]);
    await payment.done;
    expect([local.status, global.status]).toEqual([201, 201]);
    expect([local.body.expectedCash, global.body.expectedCash]).toEqual([121, 121]);
  });
});
