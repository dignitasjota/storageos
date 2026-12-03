import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import {
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from '../src/modules/billing-saas/platform-redsys/platform-redsys.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobros-calendario@storageos.local';
const DAY = 86_400_000;

interface Charge {
  date: string;
  tenantId: string;
  method: string;
  concept: string;
  amount: number;
  state: string;
  attempt?: number;
  detail?: string;
}
interface Calendar {
  charges: Charge[];
  scheduledByMethod: Record<string, number>;
  totals: {
    expected: number;
    collecting: number;
    overdue: number;
    collected: number;
    refunded: number;
  };
}

/**
 * Arreglos del calendario de cobros y de la previsión de Finanzas (03-12):
 * los dos salen de la definición única de la deuda y cuadran con «Cobros
 * pendientes».
 */
describe('Cobros: calendario y previsión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const couponCodes: string[] = [];
  const remittanceIds: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Calendario',
        role: 'superadmin',
      },
    });
    // Precios con el IVA incluido: lo previsto es el precio del plan.
    const pricing = await db.platformBillingSettings.findFirst();
    if (pricing) {
      await db.platformBillingSettings.update({
        where: { id: pricing.id },
        data: { pricesIncludeVat: true },
      });
    }
    app = await createTestApp();
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await app.close();
    await db.platformSepaRemittanceItem.deleteMany({
      where: { remittanceId: { in: remittanceIds } },
    });
    await db.platformSepaRemittance.deleteMany({ where: { id: { in: remittanceIds } } });
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.platformRedsysSettings.deleteMany({});
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(app.getHttpServer());

  async function calendar(days = 90, pastDays = 14): Promise<Calendar> {
    return (
      await http().get(`/admin/billing/calendar?days=${days}&pastDays=${pastDays}`).set(auth())
    ).body as Calendar;
  }
  const mine = (cal: Calendar, tenantId: string) =>
    cal.charges.filter((c) => c.tenantId === tenantId);

  /** Tenant que ya paga, con el periodo que se le diga. */
  async function payingTenant(
    prefix: string,
    sub: {
      periodEnd: Date;
      status?: 'active' | 'past_due';
      billingMode?: string;
      billingCycle?: 'monthly' | 'yearly';
      stripeSubscriptionId?: string;
      cancelAtPeriodEnd?: boolean;
      cancelRequestedAt?: Date;
    },
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndedAt: new Date(Date.now() - 200 * DAY) },
    });
    const row = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: sub.status ?? 'active',
        billingMode: sub.billingMode ?? 'manual',
        billingCycle: sub.billingCycle ?? 'monthly',
        currentPeriodStart: new Date(sub.periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: sub.periodEnd,
        ...(sub.stripeSubscriptionId ? { stripeSubscriptionId: sub.stripeSubscriptionId } : {}),
        ...(sub.cancelAtPeriodEnd ? { cancelAtPeriodEnd: true } : {}),
        ...(sub.cancelRequestedAt ? { cancelRequestedAt: sub.cancelRequestedAt } : {}),
      },
      include: { plan: true },
    });
    return {
      tenantId: owner.tenantId,
      price: Number(row.plan.priceMonthly),
      yearly: Number(row.plan.priceYearly),
      planName: row.plan.name,
    };
  }

  async function signedMandate(tenantId: string) {
    return db.platformSepaMandate.create({
      data: {
        tenantId,
        reference: `MND-CAL-${tenantId.slice(0, 8)}-${Date.now()}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
  }

  it('M2 y cuadre: repite las cuotas; «Previsto 30 días» = Finanzas y «Vencido» = Cobros pendientes', async () => {
    const t = await payingTenant('cal-m2', { periodEnd: new Date(Date.now() + 2 * DAY) });
    const late = await payingTenant('cal-m2late', { periodEnd: new Date(Date.now() - 5 * DAY) });

    const cal = await calendar(90);
    const rows = mine(cal, t.tenantId).filter((c) => c.state === 'scheduled');
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.amount === t.price)).toBe(true);
    // El vencido sale (aunque sea de antes de hoy) y no como previsto.
    const lateRows = mine(cal, late.tenantId);
    expect(lateRows.find((c) => c.state === 'overdue')?.amount).toBe(late.price);
    expect(new Date(lateRows.find((c) => c.state === 'scheduled')!.date).getTime()).toBeGreaterThan(
      Date.now() + 20 * DAY,
    );

    const cal30 = await calendar(30);
    const forecast = (await http().get('/admin/finance/forecast').set(auth()).expect(200)).body;
    expect(forecast.buckets[0].total).toBeCloseTo(cal30.totals.expected, 2);
    expect(forecast.buckets[0].byMethod).toEqual(cal30.scheduledByMethod);
    const rec = (await http().get('/admin/billing/receivables').set(auth()).expect(200)).body;
    expect(cal30.totals.overdue).toBeCloseTo(rec.total, 2);
    expect(forecast.overdue.total).toBeCloseTo(rec.total, 2);
    // Tramos de 30 días justos: el primero acaba donde el calendario de 30.
    expect(forecast.buckets.map((b: { fromDays: number }) => b.fromDays)).toEqual([0, 31, 61]);
  });

  it('M1: las bajas pedidas, programadas o de Stripe no se prevén y salen como «Baja prevista»', async () => {
    const asked = await payingTenant('cal-m1ask', {
      periodEnd: new Date(Date.now() + 5 * DAY),
      cancelRequestedAt: new Date(),
    });
    const scheduled = await payingTenant('cal-m1sch', {
      periodEnd: new Date(Date.now() + 5 * DAY),
    });
    await db.tenant.update({
      where: { id: scheduled.tenantId },
      data: { cancelScheduledAt: new Date(Date.now() + 20 * DAY) },
    });
    const stripe = await payingTenant('cal-m1str', {
      periodEnd: new Date(Date.now() + 5 * DAY),
      billingMode: 'stripe',
      stripeSubscriptionId: `sub_cal_${Date.now()}`,
      cancelAtPeriodEnd: true,
    });
    const cal = await calendar(90);
    expect(mine(cal, asked.tenantId).map((c) => c.state)).toEqual(['cancelling']);
    expect(mine(cal, stripe.tenantId).map((c) => c.state)).toEqual(['cancelling']);
    // La programada se cobra hasta el día de la baja (una cuota) y nada después.
    expect(mine(cal, scheduled.tenantId).map((c) => c.state)).toEqual(['scheduled', 'cancelling']);
  });

  it('M3: lo previsto lleva el cupón en las cuotas que le quedan', async () => {
    const t = await payingTenant('cal-m3', { periodEnd: new Date(Date.now() + 3 * DAY) });
    const code = `E2ECAL${Date.now()}`;
    couponCodes.push(code);
    const coupon = await db.platformCoupon.create({
      data: { code, discountType: 'percentage', discountValue: 40, durationMonths: 3 },
    });
    // Ya se usó en una cuota: le quedan dos.
    await db.platformCouponRedemption.create({
      data: { couponId: coupon.id, tenantId: t.tenantId, source: 'manual' },
    });
    const rows = mine(await calendar(90), t.tenantId).filter((c) => c.state === 'scheduled');
    const discounted = Math.round(t.price * 0.6 * 100) / 100;
    expect(rows.map((r) => r.amount)).toEqual([discounted, discounted, t.price]);
    expect(rows[0]!.detail).toContain(code);
  });

  it('M4: el adeudo en una remesa sale en su fecha de cargo, una sola vez y aparte de lo previsto', async () => {
    const periodEnd = new Date(Date.now() + 4 * DAY);
    const t = await payingTenant('cal-m4', { periodEnd, billingMode: 'sepa' });
    const mandate = await signedMandate(t.tenantId);
    const collectionDate = new Date(Date.now() + 2 * DAY);
    const remittance = await db.platformSepaRemittance.create({
      data: { name: 'Remesa e2e', messageId: `REM-CAL-${Date.now()}`, collectionDate },
    });
    remittanceIds.push(remittance.id);
    await db.platformSepaRemittanceItem.create({
      data: {
        remittanceId: remittance.id,
        tenantId: t.tenantId,
        mandateId: mandate.id,
        amount: Math.round(t.price * 100),
        sequenceType: 'FRST',
        endToEndId: `E2E-CAL-${Date.now()}`,
        periodCovered: periodEnd,
      },
    });
    const cal = await calendar(30);
    const rows = mine(cal, t.tenantId);
    const inBank = rows.find((c) => c.state === 'in_remittance');
    expect(inBank?.date.slice(0, 10)).toBe(collectionDate.toISOString().slice(0, 10));
    expect(inBank?.amount).toBe(t.price);
    // La cuota de ese periodo no sale también como prevista.
    expect(
      rows.filter(
        (c) =>
          c.state === 'scheduled' && c.date.slice(0, 10) === periodEnd.toISOString().slice(0, 10),
      ),
    ).toHaveLength(0);
    expect(cal.totals.collecting).toBeGreaterThanOrEqual(t.price);
    const forecast = (await http().get('/admin/finance/forecast').set(auth()).expect(200)).body;
    expect(forecast.inSepaRemittance.total).toBeCloseTo(cal.totals.collecting, 2);
    expect(forecast.buckets[0].total).toBeCloseTo(cal.totals.expected, 2);
  });

  it('M5: una prueba que ya domicilió sale como «Fin de prueba» con su primer cobro', async () => {
    const owner = await registerVerifiedUser(app, 'cal-m5');
    const trialEnd = new Date(Date.now() + 6 * DAY);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'trial', trialEndsAt: trialEnd },
    });
    const sub = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'trial', billingMode: 'sepa', currentPeriodEnd: trialEnd },
      include: { plan: true },
    });
    await signedMandate(owner.tenantId);
    const rows = mine(await calendar(30), owner.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: 'trial_end',
      method: 'sepa',
      amount: Number(sub.plan.priceMonthly),
    });
  });

  it('menores: plan a 0 €, devoluciones, rechazos de la tarjeta y extras con su nombre', async () => {
    const free = await payingTenant('cal-free', { periodEnd: new Date(Date.now() + 3 * DAY) });
    const freePlan = await db.subscriptionPlan.findFirst({ where: { slug: 'free' } });
    if (freePlan) {
      await db.tenantSubscription.update({
        where: { tenantId: free.tenantId },
        data: { planId: freePlan.id },
      });
    }
    const t = await payingTenant('cal-past', { periodEnd: new Date(Date.now() + 25 * DAY) });
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: t.tenantId,
        provider: 'bank_transfer',
        status: 'partially_refunded',
        amount: 50,
        refundedAmount: 20,
        refundedAt: new Date(Date.now() - DAY),
        paidAt: new Date(Date.now() - 3 * DAY),
        description: 'Add-on: Asistente IA',
      },
    });
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: t.tenantId,
        provider: 'stripe',
        status: 'failed',
        amount: 79,
        firstFailedAt: new Date(Date.now() - 2 * DAY),
        failedAttempts: 2,
      },
    });
    await db.platformRedsysOrder.create({
      data: {
        order: `7${Date.now().toString().slice(-11)}`,
        tenantId: t.tenantId,
        amountCents: 7900,
        status: 'failed',
        kind: 'auto',
        payMethod: 'card',
        dsResponse: '0190',
        createdAt: new Date(Date.now() - 4 * DAY),
      },
    });
    const cal = await calendar(30, 7);
    if (freePlan) expect(mine(cal, free.tenantId)).toHaveLength(0);
    const rows = mine(cal, t.tenantId);
    const states = rows.map((c) => c.state).sort();
    expect(states).toEqual(['failed', 'failed', 'paid', 'refunded', 'scheduled']);
    expect(rows.find((c) => c.state === 'paid')?.concept).toBe('Extra Asistente IA');
    expect(rows.find((c) => c.state === 'refunded')?.amount).toBe(20);
    expect(rows.find((c) => c.detail?.includes('0190'))?.method).toBe('redsys');
    expect(cal.totals.refunded).toBeGreaterThanOrEqual(20);
  });

  it('menor 1: el cobro con tarjeta sale el día en que lo hace la tarea diaria', async () => {
    await db.platformRedsysSettings.deleteMany({});
    await db.platformRedsysSettings.create({ data: { enabled: true, cardOnFileEnabled: true } });
    const retried = await payingTenant('cal-redsys', {
      periodEnd: new Date(Date.now() - DAY),
      status: 'past_due',
      billingMode: 'redsys',
    });
    const fresh = await payingTenant('cal-redsys1', {
      periodEnd: new Date(Date.now() - 2 * 3_600_000),
      billingMode: 'redsys',
    });
    for (const id of [retried.tenantId, fresh.tenantId]) {
      await db.platformRedsysCard.create({
        data: { tenantId: id, identifierEncrypted: 'x', lastError: null },
      });
    }
    const last = new Date(Date.now() - 3_600_000);
    await db.platformRedsysOrder.create({
      data: {
        order: `6${Date.now().toString().slice(-11)}`,
        tenantId: retried.tenantId,
        amountCents: Math.round(retried.price * 100),
        status: 'failed',
        kind: 'auto',
        payMethod: 'card',
        createdAt: last,
      },
    });
    const cal = await calendar(30);
    const retry = mine(cal, retried.tenantId).find((c) => c.state === 'retry');
    expect(retry).toMatchObject({ attempt: 2, amount: retried.price });
    expect(new Date(retry!.date).getTime()).toBe(
      nextAutoChargeRun(autoChargeRetryFrom(last)).getTime(),
    );
    const first = mine(cal, fresh.tenantId).find((c) => c.state === 'retry');
    expect(first?.attempt).toBe(1);
    // Sin intentos aún: la próxima pasada de la tarea.
    expect(first!.date).toBe(nextAutoChargeRun(new Date()).toISOString());
    // El reintento es deuda: cuenta en «Vencido», no en lo previsto.
    expect(cal.totals.overdue).toBeGreaterThanOrEqual(retried.price + fresh.price);
  });

  it('menor 7 y ciclo: un suspendido sigue previsto y el anual va una vez al año', async () => {
    const suspended = await payingTenant('cal-susp', {
      periodEnd: new Date(Date.now() + 5 * DAY),
      billingMode: 'sepa',
    });
    await db.tenant.update({ where: { id: suspended.tenantId }, data: { status: 'suspended' } });
    const yearly = await payingTenant('cal-year', {
      periodEnd: new Date(Date.now() + 5 * DAY),
      billingCycle: 'yearly',
    });
    const cal = await calendar(90);
    expect(mine(cal, suspended.tenantId).filter((c) => c.state === 'scheduled')).toHaveLength(3);
    const y = mine(cal, yearly.tenantId);
    expect(y).toHaveLength(1);
    expect(y[0]).toMatchObject({ state: 'scheduled', amount: yearly.yearly });
    expect(y[0]!.concept).toContain('(anual)');
  });
});
