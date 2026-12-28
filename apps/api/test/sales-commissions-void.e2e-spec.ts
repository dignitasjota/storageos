import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { SalesCommissionsService } from '../src/modules/admin/sales/sales-commissions.service';

import { cleanupTestTenants, uniqueTestIds } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = 'AdminTest!23';
const DAY = 86_400_000;
const EMAIL_SUPER = `void-super-${STAMP}@storageos.local`;

const madridMonth = (offset = 0): string => {
  const [y, m] = new Date()
    .toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' })
    .split('-')
    .map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7);
};

/** Comisiones cuando se anula un pago, a la vez y con saldo negativo. */
describe('Comisiones ante anulaciones y concurrencia (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let commissions: SalesCommissionsService;
  let token: string;
  let planId: string;
  let addonId: string;
  const repIds: string[] = [];
  const http = () => request(app.getHttpServer());
  const asSuper = () => ({ Authorization: `Bearer ${token}` });

  /** Comercial con 10 % de lo cobrado, 50 € por venta y 20 € por extra. */
  async function newRep(): Promise<string> {
    const n = repIds.length;
    const rep = await db.superAdmin.create({
      data: {
        email: `void-rep${n}-${STAMP}@storageos.local`,
        passwordHash: 'x',
        fullName: `Comercial ${n}`,
        role: 'sales',
        salesCommissionPlan: {
          create: { revenuePct: 10, revenueMonths: 12, perSaleAmount: 50, perAddonAmount: 20 },
        },
      },
    });
    repIds.push(rep.id);
    return rep.id;
  }

  async function newClient(repId: string, sinceDays = 40): Promise<string> {
    const { slug } = uniqueTestIds('comvoid');
    const tenant = await db.tenant.create({
      data: { name: `Test ${slug}`, slug, status: 'active', salesRepId: repId },
    });
    await db.tenantSubscription.create({
      data: {
        tenantId: tenant.id,
        planId,
        status: 'active',
        billingMode: 'manual',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      },
    });
    await db.salesAssignment.create({
      data: {
        repId,
        tenantId: tenant.id,
        source: 'manual',
        startedAt: new Date(Date.now() - sinceDays * DAY),
      },
    });
    return tenant.id;
  }

  const pay = (tenantId: string, over: Record<string, unknown> = {}) =>
    db.tenantSubscriptionPayment.create({
      data: {
        tenantId,
        provider: 'bank_transfer',
        status: 'paid',
        amount: 121,
        paidAt: new Date(),
        description: 'Cuota de la suscripción',
        ...over,
      },
    });

  const voidPayment = (tenantId: string, paymentId: string) =>
    http()
      .post(`/admin/tenants/${tenantId}/saas-payments/${paymentId}/void`)
      .set(asSuper())
      .send({ reason: 'Registrado por error' })
      .expect((r) => expect([200, 201]).toContain(r.status));

  const settle = (repId: string, month = madridMonth()) =>
    http().post('/admin/sales-team/settlements').set(asSuper()).send({ repId, month });

  const itemsOf = (tenantId: string) =>
    db.salesCommissionItem.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });

  /** Lo aprobado de un cliente (liquidado o no), en total. */
  const approvedSum = async (tenantId: string) =>
    Number(
      (
        await db.salesCommissionItem.aggregate({
          where: { tenantId, status: 'approved' },
          _sum: { amount: true },
        })
      )._sum.amount ?? 0,
    );

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.create({
      data: {
        email: EMAIL_SUPER,
        passwordHash: await argonHash(PASSWORD),
        fullName: 'Dirección',
        role: 'superadmin',
      },
    });
    planId = (await db.subscriptionPlan.findUniqueOrThrow({ where: { slug: 'starter' } })).id;
    addonId = (
      await db.subscriptionAddon.create({
        data: { slug: `test-void-${STAMP}`, name: `Extra void ${STAMP}`, priceMonthly: 20 },
      })
    ).id;
    app = await createTestApp();
    commissions = app.get(SalesCommissionsService);
    const res = await http()
      .post('/admin/auth/login')
      .send({ email: EMAIL_SUPER, password: PASSWORD });
    token = res.body.accessToken as string;
    expect(token).toBeTruthy();
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await cleanupTestTenants();
    await db.subscriptionAddon.deleteMany({ where: { id: addonId } });
    await db.superAdmin.deleteMany({ where: { id: { in: repIds } } });
    await db.superAdmin.deleteMany({ where: { email: EMAIL_SUPER } });
    await db.$disconnect();
  });

  it('anular el único pago retira el %, el fijo y la venta; si paga de verdad, vuelven', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    const payment = await pay(tenantId);
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    expect(await db.salesWin.count({ where: { tenantId } })).toBe(1);

    // Se retira al anular, sin esperar a la tarea horaria.
    await voidPayment(tenantId, payment.id);
    let items = await itemsOf(tenantId);
    expect(items.filter((i) => i.kind === 'revenue').map((i) => Number(i.amount))).toEqual([
      10, -10,
    ]);
    expect(items.find((i) => i.kind === 'sale')?.status).toBe('rejected');
    expect(await approvedSum(tenantId)).toBeCloseTo(0, 2);
    expect(await db.salesWin.count({ where: { tenantId } })).toBe(0);
    // Recalcular no lo repite.
    await commissions.computeTenant(tenantId);
    expect(await itemsOf(tenantId)).toHaveLength(items.length);
    const nothing = await settle(rep);
    expect(nothing.status).toBe(400);
    expect(nothing.body.code).toBe('settlement_not_positive');

    await pay(tenantId);
    await commissions.computeTenant(tenantId);
    items = await itemsOf(tenantId);
    expect(items.filter((i) => i.kind === 'sale')).toHaveLength(1);
    expect(items.find((i) => i.kind === 'sale')?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    expect(await db.salesWin.count({ where: { tenantId } })).toBe(1);
  });

  it('anular uno de dos pagos solo descuenta su %', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    await pay(tenantId, { paidAt: new Date(Date.now() - 2 * DAY) });
    const second = await pay(tenantId);
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(70, 2);
    await voidPayment(tenantId, second.id);
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    expect(await db.salesWin.count({ where: { tenantId } })).toBe(1);
  });

  it('lo ya liquidado no se toca: el descuento va aparte y se resta de la siguiente', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    const payment = await pay(tenantId, { paidAt: new Date(Date.now() - 35 * DAY) });
    await commissions.computeTenant(tenantId);
    const paid = await settle(rep, madridMonth(-1));
    expect(paid.status).toBe(201);
    expect(paid.body.total).toBeCloseTo(60, 2);
    const before = await db.salesCommissionItem.findMany({
      where: { settlementId: paid.body.id },
      orderBy: { id: 'asc' },
    });

    await voidPayment(tenantId, payment.id);
    expect(
      await db.salesCommissionItem.findMany({
        where: { settlementId: paid.body.id },
        orderBy: { id: 'asc' },
      }),
    ).toEqual(before);
    const settlement = await db.salesSettlement.findUniqueOrThrow({ where: { id: paid.body.id } });
    expect(Number(settlement.total)).toBeCloseTo(60, 2);
    const discounts = (await itemsOf(tenantId)).filter((i) => !i.settlementId);
    expect(discounts.map((i) => Number(i.amount)).sort((a, b) => a - b)).toEqual([-50, -10]);

    // Solo hay descuentos: no se liquida en negativo y quedan pendientes.
    const negative = await settle(rep);
    expect(negative.status).toBe(400);
    expect(negative.body.code).toBe('settlement_not_positive');
    expect(await db.salesSettlement.count({ where: { repId: rep } })).toBe(1);

    // Con ventas nuevas, se restan.
    for (let i = 0; i < 2; i += 1) {
      const other = await newClient(rep);
      await pay(other);
      await commissions.computeTenant(other);
    }
    const next = await settle(rep);
    expect(next.status).toBe(201);
    expect(next.body.total).toBeCloseTo(60, 2);
  });

  it('liquidar tiene en cuenta una anulación aún sin recalcular', async () => {
    const rep = await newRep();
    const a = await newClient(rep);
    const b = await newClient(rep);
    const wrong = await pay(a);
    await pay(b);
    await commissions.computeTenant(a);
    await commissions.computeTenant(b);
    await db.tenantSubscriptionPayment.update({
      where: { id: wrong.id },
      data: { status: 'voided', voidedAt: new Date() },
    });
    const res = await settle(rep);
    expect(res.status).toBe(201);
    expect(res.body.total).toBeCloseTo(60, 2);
  });

  it('el fijo de un extra se retira si se anula su primer cobro', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    await pay(tenantId, { paidAt: new Date(Date.now() - 5 * DAY) });
    const assigned = await db.tenantSubscriptionAddon.create({
      data: {
        tenantId,
        addonId,
        priceMonthly: 20,
        quantity: 1,
        createdAt: new Date(Date.now() - DAY),
      },
    });
    await db.salesAddonClaim.create({
      data: {
        tenantId,
        tenantAddonId: assigned.id,
        addonId,
        repId: rep,
        status: 'approved',
        partOfSale: false,
      },
    });
    const charge = () =>
      pay(tenantId, {
        provider: 'manual',
        amount: 24.2,
        description: `Extra: Extra void ${STAMP}`,
      });
    const first = await charge();
    await commissions.computeTenant(tenantId);
    const fixed = () =>
      db.salesCommissionItem.findFirstOrThrow({ where: { tenantId, kind: 'addon_sale' } });
    expect((await fixed()).status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(60 + 2 + 20, 2);
    await voidPayment(tenantId, first.id);
    expect((await fixed()).status).toBe('rejected');
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    await charge();
    await commissions.computeTenant(tenantId);
    expect((await fixed()).status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(82, 2);
  });

  it('el fijo por recuperar un cliente se retira si se anula el pago de su vuelta', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep, 60);
    await pay(tenantId, { paidAt: new Date(Date.now() - 50 * DAY) });
    const paidAt = new Date(Date.now() - 2 * DAY);
    const back = await pay(tenantId, { paidAt });
    const lead = await db.platformLead.create({
      data: { status: 'customer', source: 'admin', companyName: `Vuelve ${STAMP}`, tenantId },
    });
    await db.salesRecovery.create({
      data: {
        leadId: lead.id,
        repId: rep,
        tenantId,
        kind: 'client',
        archivedAt: new Date(Date.now() - 10 * DAY),
        recoveredAt: paidAt,
        wonAt: paidAt,
      },
    });
    await commissions.computeTenant(tenantId);
    // 10 + 50 de la primera vez y la mitad (5 + 25) de la vuelta.
    expect(await approvedSum(tenantId)).toBeCloseTo(90, 2);
    await voidPayment(tenantId, back.id);
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    // Se registra bien, con otra fecha: sigue siendo una recuperación, a la mitad.
    await pay(tenantId, { paidAt: new Date(Date.now() - 3 * DAY) });
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(90, 2);
    expect(await db.salesCommissionItem.count({ where: { tenantId, kind: 'recovery' } })).toBe(1);
    await db.platformLead.delete({ where: { id: lead.id } });
  });

  /** Deja un pago devuelto (entero si no se dice cuánto) o deshace la devolución. */
  const refund = async (tenantId: string, id: string, refunded?: number) => {
    const row = await db.tenantSubscriptionPayment.findUniqueOrThrow({ where: { id } });
    const amount = refunded ?? Number(row.amount);
    const status =
      amount === 0 ? 'paid' : amount < Number(row.amount) ? 'partially_refunded' : 'refunded';
    await db.tenantSubscriptionPayment.update({
      where: { id },
      data: { status, refundedAmount: amount, refundedAt: amount > 0 ? new Date() : null },
    });
    await commissions.computeTenant(tenantId);
    await commissions.computeTenant(tenantId);
  };

  /** Cliente que ya pagó y contrata después un extra aprobado (fijo de 20 €). */
  async function clientWithExtra(rep: string, paidDaysAgo: number, extraDaysAgo: number) {
    const tenantId = await newClient(rep, 60);
    await pay(tenantId, { paidAt: new Date(Date.now() - paidDaysAgo * DAY) });
    const assigned = await db.tenantSubscriptionAddon.create({
      data: {
        tenantId,
        addonId,
        priceMonthly: 20,
        quantity: 1,
        createdAt: new Date(Date.now() - extraDaysAgo * DAY),
      },
    });
    await db.salesAddonClaim.create({
      data: {
        tenantId,
        tenantAddonId: assigned.id,
        addonId,
        repId: rep,
        status: 'approved',
        partOfSale: false,
      },
    });
    const charge = (daysAgo = 0) =>
      pay(tenantId, {
        provider: 'manual',
        amount: 24.2,
        description: `Extra: Extra void ${STAMP}`,
        paidAt: new Date(Date.now() - daysAgo * DAY),
      });
    return { tenantId, charge };
  }

  const fixedOf = (tenantId: string, kind: string) =>
    db.salesCommissionItem.findFirst({ where: { tenantId, kind } });

  it('el fijo de un extra se retira al devolver entero su cobro, no en parte', async () => {
    const rep = await newRep();
    const { tenantId, charge } = await clientWithExtra(rep, 5, 1);
    const first = await charge();
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(60 + 2 + 20, 2);

    // En parte: baja el %, el fijo sigue.
    await refund(tenantId, first.id, 12.1);
    expect((await fixedOf(tenantId, 'addon_sale'))?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(60 + 1 + 20, 2);

    await refund(tenantId, first.id);
    expect(await fixedOf(tenantId, 'addon_sale')).toMatchObject({
      status: 'rejected',
      decisionNote: 'Se ha devuelto su cobro',
    });
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);

    // La devolución se deshace (reclamación ganada): vuelve.
    await refund(tenantId, first.id, 0);
    expect((await fixedOf(tenantId, 'addon_sale'))?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(82, 2);

    // Con otro cobro del extra que sigue en pie, el fijo se mantiene.
    await charge();
    await refund(tenantId, first.id);
    expect((await fixedOf(tenantId, 'addon_sale'))?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(82, 2);
    expect(
      await db.salesCommissionItem.count({ where: { tenantId, kind: { in: ['addon_sale'] } } }),
    ).toBe(1);
  });

  it('un extra cuyo único cobro ya se ha devuelto no genera su fijo', async () => {
    const rep = await newRep();
    const { tenantId, charge } = await clientWithExtra(rep, 5, 1);
    const first = await charge();
    await refund(tenantId, first.id);
    expect(await fixedOf(tenantId, 'addon_sale')).toBeNull();
    await charge();
    await commissions.computeTenant(tenantId);
    expect((await fixedOf(tenantId, 'addon_sale'))?.status).toBe('approved');
  });

  it('fijo de un extra ya liquidado: el descuento va en una partida nueva, una vez', async () => {
    const rep = await newRep();
    const { tenantId, charge } = await clientWithExtra(rep, 45, 40);
    const first = await charge(35);
    await commissions.computeTenant(tenantId);
    const last = await settle(rep, madridMonth());
    expect(last.status).toBe(201);
    const settledItems = () =>
      db.salesCommissionItem.findMany({
        where: { settlementId: last.body.id },
        orderBy: { id: 'asc' },
      });
    const before = await settledItems();
    expect(before.some((i) => i.kind === 'addon_sale')).toBe(true);
    // Lo ya cerrado del mes no se toca: tramo y bonus siguen como estaban.
    const closed = await db.salesCommissionItem.createManyAndReturn({
      data: ['tier', 'bonus'].map((kind) => ({
        repId: rep,
        kind,
        description: `Cierre ${kind}`,
        month: madridMonth(-1),
        amount: 15,
        status: 'approved',
      })),
    });

    await refund(tenantId, first.id);
    await Promise.all(Array.from({ length: 4 }, () => commissions.computeTenant(tenantId)));
    expect(await settledItems()).toEqual(before);
    const pending = (await itemsOf(tenantId)).filter((i) => !i.settlementId);
    expect(pending.map((i) => Number(i.amount)).sort((a, b) => a - b)).toEqual([-20, -2]);
    expect(
      await db.salesCommissionItem.findMany({
        where: { id: { in: closed.map((c) => c.id) } },
        orderBy: { kind: 'desc' },
      }),
    ).toEqual(closed);

    // Si vuelve a cobrarse, se reintegra una sola vez.
    await refund(tenantId, first.id, 0);
    expect(await approvedSum(tenantId)).toBeCloseTo(82, 2);
  });

  it('el fijo por recuperar un cliente se retira al devolver entero el pago de su vuelta', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep, 60);
    await pay(tenantId, { paidAt: new Date(Date.now() - 50 * DAY) });
    const paidAt = new Date(Date.now() - 2 * DAY);
    const back = await pay(tenantId, { paidAt });
    const lead = await db.platformLead.create({
      data: { status: 'customer', source: 'admin', companyName: `Devuelve ${STAMP}`, tenantId },
    });
    await db.salesRecovery.create({
      data: {
        leadId: lead.id,
        repId: rep,
        tenantId,
        kind: 'client',
        archivedAt: new Date(Date.now() - 10 * DAY),
        recoveredAt: paidAt,
        wonAt: paidAt,
      },
    });
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(90, 2);

    await refund(tenantId, back.id, 60.5);
    expect((await fixedOf(tenantId, 'recovery'))?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(87.5, 2);

    // La venta original sigue: solo se pierde lo de la vuelta.
    await refund(tenantId, back.id);
    expect(await fixedOf(tenantId, 'recovery')).toMatchObject({
      status: 'rejected',
      decisionNote: 'Se han devuelto los pagos de su vuelta',
    });
    expect((await fixedOf(tenantId, 'sale'))?.status).toBe('approved');
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);

    // Paga de nuevo: vuelve; ya liquidada, la devolución va en un descuento.
    const again = await pay(tenantId);
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(90, 2);
    expect((await settle(rep)).status).toBe(201);
    await refund(tenantId, again.id);
    const pending = (await itemsOf(tenantId)).filter(
      (i) => !i.settlementId && i.status === 'approved',
    );
    expect(pending.map((i) => Number(i.amount)).sort((a, b) => a - b)).toEqual([-25, -5]);
    expect((await fixedOf(tenantId, 'recovery'))?.status).toBe('approved');
    await db.platformLead.delete({ where: { id: lead.id } });
  });

  it('recálculos a la vez: una partida por cobro y un solo descuento', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    const payment = await pay(tenantId);
    await Promise.all(Array.from({ length: 6 }, () => commissions.computeTenant(tenantId)));
    let revenue = (await itemsOf(tenantId)).filter((i) => i.kind === 'revenue');
    expect(revenue).toHaveLength(1);
    await db.tenantSubscriptionPayment.update({
      where: { id: payment.id },
      data: { status: 'voided', voidedAt: new Date() },
    });
    await Promise.all(Array.from({ length: 6 }, () => commissions.computeTenant(tenantId)));
    revenue = (await itemsOf(tenantId)).filter((i) => i.kind === 'revenue');
    expect(revenue.map((i) => Number(i.amount))).toEqual([10, -10]);
  });

  it('anular y liquidar a la vez no paga de más ni pierde el descuento', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep);
    const payment = await pay(tenantId);
    await commissions.computeTenant(tenantId);
    const [, res] = await Promise.all([voidPayment(tenantId, payment.id), settle(rep)]);
    expect([201, 400, 409]).toContain(res.status);
    await commissions.computeTenant(tenantId);
    // Se haya liquidado o no, en total no queda nada ganado por ese cliente.
    expect(await approvedSum(tenantId)).toBeCloseTo(0, 2);
  });

  it('un cobro de hace más de 400 días devuelto ahora también se descuenta', async () => {
    const rep = await newRep();
    const tenantId = await newClient(rep, 600);
    const paidAt = new Date(Date.now() - 450 * DAY);
    const old = await pay(tenantId, { paidAt });
    await commissions.computeTenant(tenantId, new Date(paidAt.getTime() + DAY));
    expect(await approvedSum(tenantId)).toBeCloseTo(60, 2);
    await db.tenantSubscriptionPayment.update({
      where: { id: old.id },
      data: { status: 'partially_refunded', refundedAmount: 60.5, refundedAt: new Date() },
    });
    await commissions.computeTenant(tenantId);
    expect(await approvedSum(tenantId)).toBeCloseTo(55, 2);
  });
});
