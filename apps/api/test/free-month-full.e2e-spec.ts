import request from 'supertest';

import { BillingJobsService } from '../src/modules/billing/billing-jobs.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { ensureDefaultSeries } from './helpers/billing-fixtures';
import { createCustomer } from './helpers/customer-fixtures';
import { createFacilityWithUnits } from './helpers/facility-fixtures';
import { generalTermsHash } from './helpers/general-terms';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const DAY = 86_400_000;
const ymd = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

/**
 * El mes gratis se aplica al primer mes COMPLETO: los días sueltos de la
 * entrada se cobran y no lo gastan. Lo que se enseña antes de firmar es lo que
 * se factura, y los periodos encajan sin huecos ni solapes.
 */
describe('Mes gratis solo en meses completos (e2e)', () => {
  let app: INestApplication;
  let admin: PrismaAdminService;
  let jobs: BillingJobsService;

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    admin = app.get(PrismaAdminService);
    jobs = app.get(BillingJobsService);
  });

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
  });

  /** Trasteros a 50 €/mes sin IVA. */
  async function setup(suffix: string, units: number, nextMonthFromDay: number | null = 20) {
    const owner = await registerVerifiedUser(app, suffix);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await ensureDefaultSeries(app, owner.accessToken);
    const fac = await createFacilityWithUnits(app, owner.accessToken, { unitsCount: units });
    await admin.tenant.update({
      where: { id: owner.tenantId },
      data: { firstPaymentNextMonthFromDay: nextMonthFromDay },
    });
    const customerId = await createCustomer(app, owner.accessToken, {
      email: `${suffix}@e2e.local`,
    });
    return { owner, auth, tenantId: owner.tenantId, customerId, unitIds: fac.unitIds };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  const promo = (ctx: Ctx, code: string, months: number, extra: object = {}) =>
    http()
      .post('/promotions')
      .set(ctx.auth)
      .send({ code, name: code, discountType: 'free_months', discountValue: months, ...extra })
      .expect(201);

  async function panelContract(ctx: Ctx, unit: number, startDate: string, extra: object) {
    const res = await http()
      .post('/contracts')
      .set(ctx.auth)
      .send({
        customerId: ctx.customerId,
        unitId: ctx.unitIds[unit],
        startDate,
        priceMonthly: 50,
        depositAmount: 0,
        ...extra,
      })
      .expect(201);
    await http().post(`/contracts/${res.body.id}/sign`).set(ctx.auth).expect(200);
    return res.body.id as string;
  }

  const invoicesOf = (contractId: string) =>
    admin.invoice.findMany({
      where: { contractId, kind: 'invoice' },
      orderBy: { periodStart: 'asc' },
      include: { items: { orderBy: { position: 'asc' } } },
    });
  const freeLeft = async (contractId: string) =>
    (await admin.contract.findUniqueOrThrow({ where: { id: contractId } })).freeMonthsRemaining;

  async function runMonths(tenantId: string, from: string, months: number) {
    const [y, m] = from.split('-').map(Number) as [number, number];
    for (let i = 0; i < months; i += 1) {
      const period = {
        periodStart: ymd(new Date(Date.UTC(y, m - 1 + i, 1)))!,
        periodEnd: ymd(new Date(Date.UTC(y, m + i, 0)))!,
      };
      const first = await jobs.processGenerateRecurring({ tenantId, ...period });
      expect(first.failed).toEqual([]);
      // Repetirlo no factura nada más.
      expect((await jobs.processGenerateRecurring({ tenantId, ...period })).created).toBe(0);
    }
  }

  /** Cada factura empieza el día siguiente al fin de la anterior. */
  function expectContiguous(rows: { periodStart: Date | null; periodEnd: Date | null }[]) {
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i]!.periodStart!.getTime()).toBe(rows[i - 1]!.periodEnd!.getTime() + DAY);
    }
  }

  it('entrada los días 29, 30 y 31: se cobran esos días y el gratis es el mes completo siguiente', async () => {
    const ctx = await setup('freefull1', 4);
    await promo(ctx, 'UNO', 1);
    // Febrero corto (2027) y bisiesto (2028).
    for (const [i, [start, days, feb]] of (
      [
        ['2027-01-29', 3, '2027-02-28'],
        ['2027-01-30', 2, '2027-02-28'],
        ['2027-01-31', 1, '2027-02-28'],
        ['2028-01-31', 1, '2028-02-29'],
      ] as const
    ).entries()) {
      const id = await panelContract(ctx, i, start, { promotionCode: 'UNO' });
      const rows = await invoicesOf(id);
      expect(rows).toHaveLength(1);
      expect([ymd(rows[0]!.periodStart), ymd(rows[0]!.periodEnd)]).toEqual([start, feb]);
      expect(rows[0]!.items.map((x) => Number(x.unitPrice))).toEqual([
        Math.round((5000 * days) / 31) / 100,
        0,
      ]);
      expect(rows[0]!.items[1]!.description).toContain('mes gratis');
      expect(await freeLeft(id)).toBe(0);
    }
    await runMonths(ctx.tenantId, '2027-01', 3);
    const ids = await admin.contract.findMany({
      where: { tenantId: ctx.tenantId, startDate: { lt: new Date('2028-01-01') } },
    });
    for (const c of ids) {
      const rows = await invoicesOf(c.id);
      expect(rows).toHaveLength(2);
      expectContiguous(rows);
      expect(ymd(rows[1]!.periodEnd)).toBe('2027-03-31');
      expect(Number(rows[1]!.subtotal)).toBe(50);
    }
  });

  it('sin incluir el mes siguiente, la recurrente cobra los días y regala los meses completos', async () => {
    const ctx = await setup('freefull2', 3, null);
    await promo(ctx, 'DOS', 2);
    const partial = await panelContract(ctx, 0, '2027-01-31', { promotionCode: 'DOS' });
    const first = await panelContract(ctx, 1, '2027-01-01', { promotionCode: 'DOS' });
    // Baja a mitad de mes con meses gratis pendientes: esos días se cobran.
    const leaving = await panelContract(ctx, 2, '2027-01-31', { promotionCode: 'DOS' });
    await admin.contract.update({
      where: { id: leaving },
      data: { endDate: new Date('2027-02-14'), status: 'ending' },
    });
    await runMonths(ctx.tenantId, '2027-01', 4);

    const a = await invoicesOf(partial);
    expect(a.map((r) => Number(r.subtotal))).toEqual([1.61, 0, 0, 50]);
    const b = await invoicesOf(first);
    expect(b.map((r) => Number(r.subtotal))).toEqual([0, 0, 50, 50]);
    const c = await invoicesOf(leaving);
    expect(c.map((r) => Number(r.subtotal))).toEqual([1.61, 25]);
    [a, b, c].forEach(expectContiguous);
    expect(await freeLeft(partial)).toBe(0);
    expect(await freeLeft(leaving)).toBe(2);
  });

  it('anular la primera factura devuelve el mes gratis', async () => {
    const ctx = await setup('freefull3', 1);
    await promo(ctx, 'UNO', 1);
    const id = await panelContract(ctx, 0, '2027-01-30', { promotionCode: 'UNO' });
    expect(await freeLeft(id)).toBe(0);
    const [inv] = await invoicesOf(id);
    await http()
      .post(`/invoices/${inv!.id}/cancel`)
      .set(ctx.auth)
      .send({ reason: 'Prueba' })
      .expect(200);
    expect(await freeLeft(id)).toBe(1);
  });

  it('varios meses al entrar: los paga y el gratis es el primer mes completo de después', async () => {
    const ctx = await setup('freefull4', 1);
    await promo(ctx, 'UNO', 1);
    const id = await panelContract(ctx, 0, '2027-01-31', {
      promotionCode: 'UNO',
      firstPaymentMonths: 3,
    });
    await runMonths(ctx.tenantId, '2027-01', 6);
    const rows = await invoicesOf(id);
    expectContiguous(rows);
    expect(rows.map((r) => [ymd(r.periodEnd), Number(r.subtotal)])).toEqual([
      ['2027-04-29', 150],
      ['2027-04-30', 1.67],
      ['2027-05-31', 0],
      ['2027-06-30', 50],
    ]);
  });

  it('prepago semestral desde el 31: periodos seguidos, sin pasarse de febrero', async () => {
    const ctx = await setup('freefull5', 2);
    const id = await panelContract(ctx, 0, '2026-08-31', { billingIntervalMonths: 6 });
    // Y uno que ya venía de otro programa: factura desde el 30.
    const migrated = await panelContract(ctx, 1, '2026-02-10', { billingIntervalMonths: 6 });
    await admin.invoice.deleteMany({ where: { contractId: { in: [id, migrated] } } });
    await admin.contract.update({
      where: { id: migrated },
      data: { billingStartsOn: new Date('2026-08-30') },
    });
    await runMonths(ctx.tenantId, '2026-08', 14);
    const rows = await invoicesOf(id);
    expect(rows.map((r) => [ymd(r.periodStart), ymd(r.periodEnd)])).toEqual([
      ['2026-08-31', '2027-02-27'],
      ['2027-02-28', '2027-08-30'],
      ['2027-08-31', '2028-02-28'],
    ]);
    const other = await invoicesOf(migrated);
    expect(other.map((r) => [ymd(r.periodStart), ymd(r.periodEnd)])).toEqual([
      ['2026-08-30', '2027-02-27'],
      ['2027-02-28', '2027-08-29'],
      ['2027-08-30', '2028-02-28'],
    ]);
    expect(rows.every((r) => Number(r.subtotal) === 300)).toBe(true);
  });

  async function signOnline(token: string) {
    await http()
      .post(`/public/move-in/sign/${token}`)
      .send({
        immediateStart: true,
        signerName: 'Eva Ruiz',
        method: 'typed',
        typedSignature: 'Eva Ruiz',
        accept: true,
        generalTermsHash: await generalTermsHash(app, token),
      })
      .expect(201);
  }

  const accesses = (customerId: string) =>
    admin.accessCredential.count({ where: { customerId, status: 'active' } });

  /** El acceso sale en segundo plano al cobrarse el primer pago. */
  async function waitForAccess(customerId: string) {
    for (let i = 0; i < 60; i += 1) {
      if ((await accesses(customerId)) > 0) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('El acceso no ha llegado');
  }

  /** Un alta de autoservicio ya firmada: se paga entera y el gratis va después. */
  async function expectPaidThenFree(args: {
    ctx: Ctx;
    contractId: string;
    rent: number;
    deposit: number;
    /** Meses que facturar después, con su importe sin IVA. */
    next: number[];
    from: string;
  }) {
    const { ctx, contractId, rent, deposit } = args;
    const rows = await invoicesOf(contractId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.total)).toBe(rent);
    expect(await freeLeft(contractId)).toBe(1);
    const { customerId } = await admin.contract.findUniqueOrThrow({ where: { id: contractId } });

    // Sin pagar no hay acceso ni más facturas.
    expect(await accesses(customerId)).toBe(0);
    await runMonths(ctx.tenantId, args.from, 1);
    expect(await invoicesOf(contractId)).toHaveLength(1);

    const pay = (id: string, amount: number) =>
      http()
        .post(`/invoices/${id}/mark-paid`)
        .set(ctx.auth)
        .send({ amount, methodType: 'cash' })
        .expect(200);
    await pay(rows[0]!.id, rent);
    if (deposit > 0) {
      // Con la fianza sin pagar, tampoco.
      await new Promise((r) => setTimeout(r, 1000));
      expect(await accesses(customerId)).toBe(0);
      const receipt = await admin.invoice.findFirstOrThrow({
        where: { contractId, kind: 'deposit_receipt' },
      });
      await pay(receipt.id, deposit);
    }
    await waitForAccess(customerId);

    await runMonths(ctx.tenantId, args.from, 4);
    const all = await invoicesOf(contractId);
    expectContiguous(all);
    expect(all.slice(1).map((r) => Number(r.subtotal))).toEqual(args.next);
    expect(await freeLeft(contractId)).toBe(0);
  }

  it.each([0, 80])(
    'reserva online con fianza de %i €: el primer pago va entero y el gratis es el mes completo siguiente',
    async (deposit) => {
      const ctx = await setup(`freeweb${deposit}`, 3);
      await admin.unitType.updateMany({
        where: { tenantId: ctx.tenantId },
        data: { defaultDepositAmount: deposit },
      });
      await promo(ctx, 'WEBUNO', 1, { announceOnWeb: true });
      const avail = await http()
        .get(`/public/move-in/book/${ctx.owner.slug}/availability`)
        .expect(200);
      const facility = avail.body.facilities[0];
      const base = { facilityId: facility.id, unitTypeId: facility.unitTypes[0].id };
      for (const [startDate, rent, next] of [
        ['2027-01-01', 60.5, [0, 50, 50]],
        ['2027-01-15', 33.18, [0, 50, 50]], // 17/31 de 50 €, con IVA
        ['2027-01-28', 68.3, [0, 50]], // 4/31 más febrero entero
      ] as [string, number, number[]][]) {
        const quote = await http()
          .post(`/public/move-in/book/${ctx.owner.slug}/quote`)
          .send({ ...base, months: 1, startDate, couponCode: 'WEBUNO' })
          .expect(200);
        expect(quote.body.totalToPay).toBe(rent + deposit);
        expect(quote.body.firstMonth.freeMonth).toBe(false);
        expect(quote.body.promotion).toMatchObject({ freeMonths: 1, freeAfterFirstPayment: true });
        const booking = await http()
          .post(`/public/move-in/book/${ctx.owner.slug}`)
          .send({
            ...base,
            startDate,
            couponCode: 'WEBUNO',
            customer: {
              phone: '600000000',
              documentNumber: '12345678Z',
              firstName: 'Eva',
              lastName: 'Ruiz',
              email: `free-${deposit}-${startDate}@e2e.local`,
            },
          })
          .expect(201);
        const token = booking.body.signingToken as string;
        const view = () => http().get(`/public/move-in/sign/${token}`).expect(200);
        const before = await view();
        expect(before.body.firstPayment.totalToPay).toBe(rent + deposit);
        expect(before.body.firstPayment.promotion.freeAfterFirstPayment).toBe(true);
        expect(before.body.termsText).toContain(
          '1 mes gratis (el primer mes completo después del primer pago;',
        );
        await signOnline(token);
        // Con el enlace abierto otra vez para pagar: lo mismo que antes de firmar.
        const after = await view();
        expect(after.body.firstPayment.totalToPay).toBe(rent + deposit);
        expect(after.body.firstPayment.promotion).toMatchObject({
          freeMonths: 1,
          freeAfterFirstPayment: true,
        });
        await expectPaidThenFree({
          ctx,
          contractId: booking.body.contractId,
          rent,
          deposit,
          next,
          from: '2027-01',
        });
      }
    },
    180_000,
  );

  it('área de clientes: con la oferta del trastero, el primer pago también va entero', async () => {
    const ctx = await setup('freeportal', 2);
    await panelContract(ctx, 0, '2026-01-01', {});
    // Desde el día 2, para que hoy (salvo el día 1) incluya ya el mes siguiente.
    await admin.tenant.update({
      where: { id: ctx.tenantId },
      data: { firstPaymentNextMonthFromDay: 2 },
    });
    const unitId = ctx.unitIds[1]!;
    await http()
      .post('/promotions/unit-offers')
      .set(ctx.auth)
      .send({ unitId, freeMonths: 1, validDays: 30 })
      .expect(201);
    const link = await http().post(`/customers/${ctx.customerId}/portal-link`).set(ctx.auth);
    const session = await http()
      .post('/portal/login/consume')
      .send({ token: new URL(link.body.url).searchParams.get('token') });
    const portal = { Authorization: `Bearer ${session.body.accessToken}` };
    const quote = await http()
      .post(`/portal/me/units/${unitId}/quote`)
      .set(portal)
      .send({ months: 1 })
      .expect((r) => expect(r.status).toBeLessThan(300));
    expect(quote.body.firstMonth.freeMonth).toBe(false);
    const booked = await http()
      .post('/portal/me/contracts')
      .set(portal)
      .send({ unitId, months: 1 })
      .expect(201);
    await signOnline(booked.body.signingToken);
    const [inv] = await invoicesOf(booked.body.contractId);
    expect(inv!.items.every((x) => Number(x.unitPrice) > 0)).toBe(true);
    expect(Number(inv!.total)).toBeCloseTo(quote.body.totalToPay - quote.body.deposit, 2);
    expect(await freeLeft(booked.body.contractId)).toBe(1);
  });

  it('contrato del equipo firmado por enlace: el mes completo del primer pago sale gratis', async () => {
    const ctx = await setup('freelink', 1);
    await promo(ctx, 'UNO', 1);
    const res = await http()
      .post('/contracts')
      .set(ctx.auth)
      .send({
        customerId: ctx.customerId,
        unitId: ctx.unitIds[0],
        startDate: '2027-01-30',
        priceMonthly: 50,
        depositAmount: 0,
        promotionCode: 'UNO',
      })
      .expect(201);
    const sent = await http()
      .post(`/contracts/${res.body.id}/request-signature`)
      .set(ctx.auth)
      .send({})
      .expect((r) => expect(r.status).toBeLessThan(300));
    const token = (sent.body.signingUrl as string).split('/').pop()!;
    const view = () => http().get(`/public/move-in/sign/${token}`).expect(200);
    const before = await view();
    expect(before.body.firstPayment.totalToPay).toBe(3.91);
    expect(before.body.termsText).toContain('1 mes gratis (el primer mes completo; los días');
    await signOnline(token);
    expect((await view()).body.firstPayment.totalToPay).toBe(3.91);
    const rows = await invoicesOf(res.body.id);
    expect(rows.map((r) => Number(r.total))).toEqual([3.91]);
    expect(await freeLeft(res.body.id)).toBe(0);
  });
});
