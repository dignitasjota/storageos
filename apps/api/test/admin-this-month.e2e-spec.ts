import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { madridMonthIndex, monthIndexStart } from '../src/common/saas-metrics';

import { registerVerifiedUser } from './helpers/auth-flow';
import { assignPlatformCoupon } from './helpers/platform-coupon';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-this-month@storageos.local';
const SUPPORT_EMAIL = 'support-this-month@storageos.local';
const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

interface MethodRow {
  method: string;
  expected: number;
  collected: number;
  inProgress: number;
  pending: number;
}
interface ThisMonth {
  label: string;
  month: string;
  vatIncluded: boolean;
  expected: number;
  collectedGross: number;
  refunded: number;
  collected: number;
  collectedCount: number;
  inRemittance: number;
  inRemittanceTenants: number;
  charging: number;
  pending: number;
  pendingTenants: number;
  pendingOverdue: number;
  overdue: number;
  overdueTenants: number;
  collectedPct: number | null;
  byMethod: MethodRow[];
}
interface Charge {
  date: string;
  tenantId: string;
  state: string;
  amount: number;
}

/**
 * «Este mes» de Métricas: esperado, cobrado, en remesa, pendiente y vencido de
 * meses anteriores, y que cuadra con «Cobros pendientes», el calendario y la
 * caja del mes de Finanzas.
 */
describe('Admin: este mes (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let supportToken: string;
  const remittanceIds: string[] = [];
  const couponCodes: string[] = [];
  const addonSlugs: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await db.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin Mes', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte Mes', role: 'support' },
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
    const login = async (email: string) =>
      (
        await request(app.getHttpServer())
          .post('/admin/auth/login')
          .send({ email, password: 'AdminTest!23' })
      ).body.accessToken as string;
    token = await login(ADMIN_EMAIL);
    supportToken = await login(SUPPORT_EMAIL);
  });

  afterAll(async () => {
    await app.close();
    await db.platformSepaRemittanceItem.deleteMany({
      where: { remittanceId: { in: remittanceIds } },
    });
    await db.platformSepaRemittance.deleteMany({ where: { id: { in: remittanceIds } } });
    await cleanupTestTenants();
    await db.platformCoupon.deleteMany({ where: { code: { in: couponCodes } } });
    await db.subscriptionAddon.deleteMany({ where: { slug: { in: addonSlugs } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.$disconnect();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(app.getHttpServer());
  const thisMonth = async (vat?: 'without') =>
    (
      await http()
        .get(`/admin/finance/this-month${vat ? '?vat=without' : ''}`)
        .set(auth())
        .expect(200)
    ).body as ThisMonth;
  const method = (m: ThisMonth, key: string) => m.byMethod.find((r) => r.method === key)!;

  async function payingTenant(
    prefix: string,
    sub: { periodEnd: Date; billingMode?: string; exempt?: boolean },
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        status: 'active',
        trialEndedAt: new Date(Date.now() - 200 * DAY),
        ...(sub.exempt ? { billingExempt: true } : {}),
      },
    });
    const row = await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'active',
        billingMode: sub.billingMode ?? 'manual',
        billingCycle: 'monthly',
        currentPeriodStart: new Date(sub.periodEnd.getTime() - 30 * DAY),
        currentPeriodEnd: sub.periodEnd,
      },
      include: { plan: true },
    });
    return { tenantId: owner.tenantId, price: Number(row.plan.priceMonthly) };
  }

  it('esperado = cobrado + en remesa + pendiente; vencido aparte; cuadra con las otras pantallas', async () => {
    const now = Date.now();
    const idx = madridMonthIndex(new Date(now));
    const monthStart = monthIndexStart(idx).getTime();
    const monthEnd = monthIndexStart(idx + 1).getTime();
    // Un instante ya pasado de este mes y otro por llegar.
    const pastThisMonth = new Date(Math.floor((monthStart + now) / 2));
    const laterThisMonth = new Date(Math.floor((now + monthEnd) / 2));
    const nextMonth = new Date(monthEnd + 10 * DAY);

    const before = await thisMonth();

    // A: cuota de este mes ya cobrada (transferencia).
    const paid = await payingTenant('mes-pagado', { periodEnd: nextMonth });
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: paid.tenantId,
        provider: 'bank_transfer',
        status: 'paid',
        amount: paid.price,
        paidAt: pastThisMonth,
        planName: 'Cuota',
      },
    });
    // B: cuota que vence más adelante este mes, a mano.
    const pending = await payingTenant('mes-pendiente', { periodEnd: laterThisMonth });
    // C: domiciliada, con el adeudo de este mes en una remesa sin confirmar.
    const sepa = await payingTenant('mes-remesa', {
      periodEnd: laterThisMonth,
      billingMode: 'sepa',
    });
    const mandate = await db.platformSepaMandate.create({
      data: {
        tenantId: sepa.tenantId,
        reference: `MND-MES-${sepa.tenantId.slice(0, 8)}-${now}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    const remittance = await db.platformSepaRemittance.create({
      data: { name: 'Remesa e2e mes', messageId: `REM-MES-${now}`, collectionDate: laterThisMonth },
    });
    remittanceIds.push(remittance.id);
    await db.platformSepaRemittanceItem.create({
      data: {
        remittanceId: remittance.id,
        tenantId: sepa.tenantId,
        mandateId: mandate.id,
        amount: Math.round(sepa.price * 100),
        sequenceType: 'FRST',
        endToEndId: `E2E-MES-${now}`,
        periodCovered: laterThisMonth,
      },
    });
    // D: debe la cuota del mes pasado (y la de este mes le toca también).
    const late = await payingTenant('mes-vencido', { periodEnd: new Date(monthStart - 5 * DAY) });
    // E: exenta con deuda: no cuenta.
    const exempt = await payingTenant('mes-exenta', {
      periodEnd: new Date(monthStart - 5 * DAY),
      exempt: true,
    });
    // F: con un cupón del 40 % en la cuota de este mes.
    const coupon = await payingTenant('mes-cupon', { periodEnd: laterThisMonth });
    const code = `E2EMES${now}`;
    couponCodes.push(code);
    const c = await db.platformCoupon.create({
      data: { code, discountType: 'percentage', discountValue: 40, durationMonths: 3 },
    });
    await assignPlatformCoupon(db, coupon.tenantId, c.id, 3);
    // G: un extra a mano que se cobra este mes (su cuota, el mes que viene).
    const extra = await payingTenant('mes-extra', { periodEnd: nextMonth });
    const slug = `e2e-mes-extra-${now}`;
    addonSlugs.push(slug);
    const addon = await db.subscriptionAddon.create({
      data: { slug, name: 'Extra e2e', priceMonthly: 12 },
    });
    await db.tenantSubscriptionAddon.create({
      data: {
        tenantId: extra.tenantId,
        addonId: addon.id,
        priceMonthly: 12,
        billingMode: 'manual',
        nextChargeAt: laterThisMonth,
      },
    });

    const after = await thisMonth();
    expect(after.month).toMatch(/^\d{4}-\d{2}$/);
    expect(after.label).toMatch(/ de \d{4}$/);

    // El calendario (la misma proyección) dice cuándo le toca la 2.ª cuota a D.
    const cal = (
      await http()
        .get(`/admin/billing/calendar?days=${Math.ceil((monthEnd - now) / DAY) + 1}&pastDays=0`)
        .set(auth())
        .expect(200)
    ).body as { charges: Charge[]; totals: { overdue: number } };
    expect(cal.charges.some((x) => x.tenantId === exempt.tenantId)).toBe(false);
    const lateRows = cal.charges.filter((x) => x.tenantId === late.tenantId);
    const lateOverdue = lateRows.find((x) => x.state === 'overdue')!;
    // Las dos cuotas vencidas juntas (si la de este mes ya pasó) o una vencida y otra prevista.
    const lateThisMonthOverdue = round2(lateOverdue.amount - late.price);

    const d = (k: keyof ThisMonth) => round2((after[k] as number) - (before[k] as number));
    const couponAmount = round2(coupon.price * 0.6);
    expect(d('collected')).toBeCloseTo(paid.price, 2);
    expect(d('collectedCount')).toBe(1);
    expect(d('inRemittance')).toBeCloseTo(sepa.price, 2);
    expect(d('inRemittanceTenants')).toBe(1);
    expect(d('overdue')).toBeCloseTo(late.price, 2);
    expect(d('overdueTenants')).toBe(1);
    expect(d('pending')).toBeCloseTo(pending.price + late.price + couponAmount + 12, 2);
    expect(d('pendingTenants')).toBe(4);
    expect(d('pendingOverdue')).toBeCloseTo(lateThisMonthOverdue, 2);
    expect(d('expected')).toBeCloseTo(
      paid.price + sepa.price + pending.price + late.price + couponAmount + 12,
      2,
    );
    expect(round2(method(after, 'sepa').inProgress - method(before, 'sepa').inProgress)).toBe(
      sepa.price,
    );
    expect(round2(method(after, 'manual').collected - method(before, 'manual').collected)).toBe(
      paid.price,
    );

    // Identidades.
    // Esperado = cobrado bruto + en curso + pendiente (lo devuelto va aparte).
    expect(after.expected).toBeCloseTo(
      after.collectedGross + after.inRemittance + after.charging + after.pending,
      2,
    );
    expect(after.collected).toBeCloseTo(after.collectedGross - after.refunded, 2);
    expect(round2(after.byMethod.reduce((s, m) => s + m.expected, 0))).toBeCloseTo(
      after.expected,
      2,
    );
    // Vencido (meses anteriores + lo que venció este mes) = «Cobros pendientes» = calendario.
    const rec = (await http().get('/admin/billing/receivables').set(auth()).expect(200)).body;
    expect(after.overdue + after.pendingOverdue).toBeCloseTo(rec.total, 2);
    expect(after.overdue + after.pendingOverdue).toBeCloseTo(cal.totals.overdue, 2);
    // Caja del mes de Finanzas: mismo cobrado, mismo resto previsto, mismo vencido.
    const cash = (await http().get('/admin/finance/cash-month').set(auth()).expect(200)).body;
    expect(after.collected).toBeCloseTo(cash.collected, 2);
    expect(after.pending - after.pendingOverdue + after.inRemittance + after.charging).toBeCloseTo(
      cash.expectedRest,
      2,
    );
    expect(after.overdue + after.pendingOverdue).toBeCloseTo(cash.overdue, 2);
    expect(after.label).toBe(cash.label);

    // Sin IVA: todo dividido por el tipo.
    const noVat = await thisMonth('without');
    expect(noVat.vatIncluded).toBe(false);
    expect(noVat.expected * 1.21).toBeCloseTo(after.expected, 0);
    expect(noVat.collected * 1.21).toBeCloseTo(after.collected, 0);
  });

  it('lo lee también el soporte; sin sesión, 401', async () => {
    await http()
      .get('/admin/finance/this-month')
      .set({ Authorization: `Bearer ${supportToken}` })
      .expect(200);
    await http().get('/admin/finance/this-month').expect(401);
  });
});
