import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridMonthStart, madridYearMonth } from './helpers/madrid-date';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobrado-unico@storageos.local';
const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

interface Cash {
  gross: number;
  refunded: number;
  net: number;
}

/**
 * «Cobrado» de la plataforma con una sola definición: lo cobrado en el periodo
 * por la fecha de cobro, menos lo devuelto en él por la fecha de la devolución,
 * sin cuentas exentas. Calendario, «Hoy», Finanzas (caja del mes, resumen y por
 * forma de cobro), Métricas (ingresos por mes, periodo, serie por forma de
 * cobro), el informe mensual y «Este mes» dan las mismas cifras.
 */
describe('Admin: cobrado único (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  const remittanceIds: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Cobrado',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    token = (
      await request(app.getHttpServer())
        .post('/admin/auth/login')
        .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken as string;
  });

  afterAll(async () => {
    await app.close();
    await db.platformSepaRemittanceItem.deleteMany({
      where: { remittanceId: { in: remittanceIds } },
    });
    await db.platformSepaRemittance.deleteMany({ where: { id: { in: remittanceIds } } });
    await cleanupTestTenants();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const get = async <T>(url: string): Promise<T> =>
    (
      await http()
        .get(url)
        .set({ Authorization: `Bearer ${token}` })
        .expect(200)
    ).body as T;

  async function payingTenant(prefix: string, opts: { exempt?: boolean; sepa?: boolean } = {}) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        status: 'active',
        trialEndedAt: new Date(Date.now() - 200 * DAY),
        ...(opts.exempt ? { billingExempt: true } : {}),
      },
    });
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: opts.sepa ? 'sepa' : 'manual',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(Date.now() - 10 * DAY),
        currentPeriodEnd: new Date(Date.now() + 20 * DAY),
      },
    });
    return owner.tenantId;
  }

  /** Todas las pantallas: últimos 7 días (calendario y «Hoy») y este mes (el resto). */
  async function snapshot() {
    const month = madridYearMonth(0);
    const [cal, today, thisMonth, cashMonth, finance, finance1, metrics, report, series] =
      await Promise.all([
        get<{
          totals: { collectedGross: number; refunded: number; collected: number };
          charges: { tenantId: string; state: string; concept: string; amount: number }[];
        }>('/admin/billing/calendar?days=1&pastDays=7'),
        get<{ kpis: { collectedGross7d: number; refunded7d: number; collected7d: number } }>(
          '/admin/today?fresh=1',
        ),
        get<{
          collectedGross: number;
          refunded: number;
          collected: number;
          expected: number;
          inRemittance: number;
          charging: number;
          pending: number;
          byMethod: { method: string; collectedGross: number; refunded: number }[];
        }>('/admin/finance/this-month'),
        get<{ collectedGross: number; refunded: number; collected: number }>(
          '/admin/finance/cash-month',
        ),
        get<{
          grossTotal: number;
          refundedTotal: number;
          collectedTotal: number;
          bySource: Record<string, number>;
          bySourceDetail: Record<string, Cash>;
          monthly: { gross: number; refunded: number; total: number }[];
        }>('/admin/finance?months=2'),
        get<{
          grossTotal: number;
          refundedTotal: number;
          collectedTotal: number;
          bySourceDetail: Record<string, Cash>;
        }>('/admin/finance?months=1'),
        get<{
          monthlySaasRevenue: { collectedGross: number; refunded: number; collected: number }[];
        }>('/admin/metrics?months=2'),
        get<{ collectedGross: number; refunded: number; collected: number }>(
          `/admin/business/monthly-report?month=${month}`,
        ),
        get<{ series: { values: number[] }[] }>('/admin/metrics/revenue-series?by=source&months=1'),
      ]);
    const metricsMonths = metrics.monthlySaasRevenue;
    const thisMonthRevenue = metricsMonths[metricsMonths.length - 1]!;
    const prevMonthRevenue = metricsMonths[metricsMonths.length - 2]!;
    const financeThis = finance.monthly[finance.monthly.length - 1]!;
    const financePrev = finance.monthly[finance.monthly.length - 2]!;
    const financeMonth: Cash = {
      gross: finance1.grossTotal,
      refunded: finance1.refundedTotal,
      net: finance1.collectedTotal,
    };
    const byMethod = (m: string) => thisMonth.byMethod.find((r) => r.method === m)!;
    return {
      cal,
      week: {
        calendar: {
          gross: cal.totals.collectedGross,
          refunded: cal.totals.refunded,
          net: cal.totals.collected,
        },
        today: {
          gross: today.kpis.collectedGross7d,
          refunded: today.kpis.refunded7d,
          net: today.kpis.collected7d,
        },
      },
      month: {
        thisMonth: {
          gross: thisMonth.collectedGross,
          refunded: thisMonth.refunded,
          net: thisMonth.collected,
        },
        cashMonth: {
          gross: cashMonth.collectedGross,
          refunded: cashMonth.refunded,
          net: cashMonth.collected,
        },
        financeMonthly: {
          gross: financeThis.gross,
          refunded: financeThis.refunded,
          net: financeThis.total,
        },
        finance: financeMonth,
        metrics: {
          gross: thisMonthRevenue.collectedGross,
          refunded: thisMonthRevenue.refunded,
          net: thisMonthRevenue.collected,
        },
        report: { gross: report.collectedGross, refunded: report.refunded, net: report.collected },
      },
      prevMonth: {
        finance: {
          gross: financePrev.gross,
          refunded: financePrev.refunded,
          net: financePrev.total,
        },
        metrics: {
          gross: prevMonthRevenue.collectedGross,
          refunded: prevMonthRevenue.refunded,
          net: prevMonthRevenue.collected,
        },
      },
      seriesNet: round2(series.series.reduce((s, x) => s + x.values.reduce((a, b) => a + b, 0), 0)),
      financeBySource: finance1.bySourceDetail,
      thisMonthByMethod: {
        stripe: byMethod('stripe'),
        sepa: byMethod('sepa'),
        redsys: byMethod('redsys'),
        manual: byMethod('manual'),
      },
      thisMonthIdentity: round2(
        thisMonth.collectedGross +
          thisMonth.inRemittance +
          thisMonth.charging +
          thisMonth.pending -
          thisMonth.expected,
      ),
    };
  }

  const diff = (a: Cash, b: Cash): Cash => ({
    gross: round2(a.gross - b.gross),
    refunded: round2(a.refunded - b.refunded),
    net: round2(a.net - b.net),
  });

  it('todas las pantallas dan el mismo cobrado, devuelto y neto', async () => {
    const now = Date.now();
    const monthStart = madridMonthStart(0).getTime();
    // Instantes a la vez de este mes y de los últimos 7 días.
    const lo = Math.max(monthStart, now - 7 * DAY + 3_600_000);
    const at = (k: number) => new Date(lo + Math.floor(((now - 60_000 - lo) * k) / 10));
    const lastMonth = new Date(monthStart - 10 * DAY);

    const before = await snapshot();

    // Un cobro de Stripe, uno de Redsys y uno a mano (transferencia).
    const stripe = await payingTenant('cobrado-stripe');
    await db.tenantSubscriptionPayment.create({
      data: { tenantId: stripe, provider: 'stripe', status: 'paid', amount: 60.5, paidAt: at(1) },
    });
    const redsys = await payingTenant('cobrado-redsys');
    await db.tenantSubscriptionPayment.create({
      data: { tenantId: redsys, provider: 'redsys', status: 'paid', amount: 30, paidAt: at(2) },
    });
    const manual = await payingTenant('cobrado-manual');
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: manual,
        provider: 'bank_transfer',
        status: 'paid',
        amount: 45,
        paidAt: at(3),
      },
    });
    // Un cobro con tarjeta de este mes devuelto en parte este mismo mes.
    const partial = await payingTenant('cobrado-parcial');
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: partial,
        provider: 'stripe',
        status: 'partially_refunded',
        amount: 100,
        refundedAmount: 20,
        paidAt: at(4),
        refundedAt: at(5),
      },
    });
    // Un pago del mes pasado devuelto este mes: el mes pasado cuenta 79 y este, −79.
    const late = await payingTenant('cobrado-devuelto');
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: late,
        provider: 'stripe',
        status: 'refunded',
        amount: 79,
        refundedAmount: 79,
        paidAt: lastMonth,
        refundedAt: at(6),
      },
    });
    // Un adeudo SEPA cobrado con la remesa y devuelto por el banco (con la ruta real).
    const sepa = await payingTenant('cobrado-sepa', { sepa: true });
    const sepaPayment = await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: sepa,
        provider: 'sepa',
        status: 'paid',
        amount: 79,
        paidAt: at(7),
        periodStart: new Date(now - 10 * DAY),
        periodEnd: new Date(now + 20 * DAY),
      },
    });
    const mandate = await db.platformSepaMandate.create({
      data: {
        tenantId: sepa,
        reference: `MND-COBRADO-${now}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    const remittance = await db.platformSepaRemittance.create({
      data: {
        name: 'Remesa e2e cobrado',
        messageId: `REM-COBRADO-${now}`,
        collectionDate: at(7),
        status: 'confirmed',
      },
    });
    remittanceIds.push(remittance.id);
    const item = await db.platformSepaRemittanceItem.create({
      data: {
        remittanceId: remittance.id,
        tenantId: sepa,
        mandateId: mandate.id,
        amount: 7900,
        sequenceType: 'FRST',
        endToEndId: `E2E-COBRADO-${now}`,
        periodCovered: new Date(now + 20 * DAY),
        itemStatus: 'collected',
        paymentId: sepaPayment.id,
      },
    });
    await http()
      .post(`/admin/platform-sepa/remittance-items/${item.id}/bounce`)
      .set({ Authorization: `Bearer ${token}` })
      .send({ reason: 'Saldo insuficiente' })
      .expect(200);
    // Un adeudo rechazado al presentar la remesa: no llegó a cobrarse, no resta.
    const rejected = await payingTenant('cobrado-rechazo', { sepa: true });
    const rejectedMandate = await db.platformSepaMandate.create({
      data: {
        tenantId: rejected,
        reference: `MND-RECHAZO-${now}`,
        ibanEncrypted: 'x',
        ibanLast4: '0001',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    await db.platformSepaRemittanceItem.create({
      data: {
        remittanceId: remittance.id,
        tenantId: rejected,
        mandateId: rejectedMandate.id,
        amount: 5000,
        sequenceType: 'FRST',
        endToEndId: `E2E-RECHAZO-${now}`,
        periodCovered: new Date(now + 21 * DAY),
        itemStatus: 'bounced',
        bouncedAt: at(8),
        bounceReason: 'Rechazado por el banco al presentar la remesa',
      },
    });
    // Una cuenta exenta con un cobro y una devolución: no cuenta en ninguna pantalla.
    const exempt = await payingTenant('cobrado-exenta', { exempt: true });
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: exempt,
        provider: 'stripe',
        status: 'partially_refunded',
        amount: 500,
        refundedAmount: 50,
        paidAt: at(2),
        refundedAt: at(3),
      },
    });

    const after = await snapshot();

    // Cobrado: 60,50 + 30 + 45 + 100 + 79 (SEPA). Devuelto: 20 + 79 (mes pasado) + 79 (SEPA).
    const expected: Cash = { gross: 314.5, refunded: 178, net: 136.5 };
    for (const [screen, cash] of Object.entries(after.week)) {
      expect([screen, diff(cash, before.week[screen as keyof typeof before.week])]).toEqual([
        screen,
        expected,
      ]);
    }
    for (const [screen, cash] of Object.entries(after.month)) {
      expect([screen, diff(cash, before.month[screen as keyof typeof before.month])]).toEqual([
        screen,
        expected,
      ]);
    }
    expect(round2(after.seriesNet - before.seriesNet)).toBe(expected.net);

    // El mes pasado: el pago devuelto cuenta entero (79) y sin devolución.
    for (const [screen, cash] of Object.entries(after.prevMonth)) {
      expect([
        screen,
        diff(cash, before.prevMonth[screen as keyof typeof before.prevMonth]),
      ]).toEqual([screen, { gross: 79, refunded: 0, net: 79 }]);
    }

    // Por forma de cobro: la devolución resta de la forma con la que se cobró.
    const byMethod = {
      stripe: { gross: 160.5, refunded: 99 },
      sepa: { gross: 79, refunded: 79 },
      redsys: { gross: 30, refunded: 0 },
      manual: { gross: 45, refunded: 0 },
    } as const;
    for (const [m, v] of Object.entries(byMethod)) {
      const key = m as keyof typeof byMethod;
      const fin = after.financeBySource[key]!;
      const finBefore = before.financeBySource[key]!;
      expect([
        m,
        round2(fin.gross - finBefore.gross),
        round2(fin.refunded - finBefore.refunded),
      ]).toEqual([m, v.gross, v.refunded]);
      const tm = after.thisMonthByMethod[key];
      const tmBefore = before.thisMonthByMethod[key];
      expect([
        m,
        round2(tm.collectedGross - tmBefore.collectedGross),
        round2(tm.refunded - tmBefore.refunded),
      ]).toEqual([m, v.gross, v.refunded]);
    }

    // «Este mes»: esperado = cobrado bruto + en curso + pendiente.
    expect(after.thisMonthIdentity).toBe(0);

    // Calendario: sin la cuenta exenta; el rechazo no es una devolución.
    const rows = after.cal.charges;
    expect(rows.some((r) => r.tenantId === exempt)).toBe(false);
    expect(rows.find((r) => r.tenantId === rejected)).toMatchObject({
      state: 'failed',
      concept: 'Adeudo SEPA rechazado al presentar la remesa',
    });
    expect(rows.find((r) => r.tenantId === sepa && r.state === 'bounced')).toMatchObject({
      amount: 79,
    });
    expect(rows.find((r) => r.tenantId === late && r.state === 'refunded')).toMatchObject({
      amount: 79,
    });
    expect(rows.some((r) => r.tenantId === late && r.state === 'paid')).toBe(false);
  });
});
