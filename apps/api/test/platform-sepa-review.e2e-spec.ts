import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformSepaRemittanceService } from '../src/modules/billing-saas/platform-sepa/platform-sepa-remittance.service';
import { PlatformSepaRetentionService } from '../src/modules/billing-saas/platform-sepa/platform-sepa-retention.service';
import { subscriptionDueOf } from '../src/modules/billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { anonymizeNow } from './helpers/anonymize';
import { registerVerifiedUser } from './helpers/auth-flow';
import { madridToday } from './helpers/madrid-date';
import { assignPlatformCoupon } from './helpers/platform-coupon';
import {
  futureCollectionDate,
  PLATFORM_CREDITOR_ADDRESS,
  platformMandateBody,
} from './helpers/platform-sepa';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';

const ADMIN_EMAIL = 'admin-platform-sepa-review@storageos.local';
const SUPPORT_EMAIL = 'support-platform-sepa-review@storageos.local';
const DAY = 24 * 3600 * 1000;

/**
 * Revisión de «Cuenta SEPA» y «Remesas SEPA» (2026-12): devoluciones fuera de
 * orden, dos devoluciones seguidas, cuotas atrasadas en un adeudo, cupón del
 * 100 %, confirmar con la fecha de cobro y rechazados, adeudos que salen de la
 * remesa (baja, cambio de forma de pago, pago por otra vía), domiciliación
 * desactivada, fichero solo para superadmin y vista previa sin escrituras.
 */
describe('Platform SEPA — revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminToken: string;
  let supportToken: string;
  let remittances: PlatformSepaRemittanceService;

  const http = () => request(app.getHttpServer());
  const admin = () => ({ Authorization: `Bearer ${adminToken}` });
  const support = () => ({ Authorization: `Bearer ${supportToken}` });
  const settingsBody = (over: Record<string, unknown> = {}) => ({
    creditorName: 'TrasterOS SL',
    ...PLATFORM_CREDITOR_ADDRESS,
    creditorId: 'ES23ZZZ47690558N',
    creditorIban: 'ES9121000418450200051332',
    enabled: true,
    ...over,
  });

  async function login(email: string): Promise<string> {
    const res = await http().post('/admin/auth/login').send({ email, password: 'AdminTest!23' });
    if (res.status !== 200 && res.status !== 201) throw new Error(`login ${res.status}`);
    return res.body.accessToken as string;
  }

  /** Tenant que paga por domiciliación, con el mandato firmado y el periodo dado. */
  async function sepaTenant(label: string, periodEnd: Date) {
    const owner = await registerVerifiedUser(app, label);
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { status: 'active' },
    });
    await http()
      .post('/settings/saas-billing/sepa-mandate')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send(platformMandateBody('ES9121000418450200051332'))
      .expect(200);
    await http()
      .post(`/admin/tenants/${owner.tenantId}/billing-mode`)
      .set(admin())
      .send({ mode: 'sepa' })
      .expect(200);
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { currentPeriodEnd: periodEnd, status: 'active' },
    });
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'active' } });
    return owner;
  }

  /** Remesa de un tenant, con la fecha de cobro ya llegada para poder confirmarla. */
  async function remittanceFor(tenantId: string, name: string): Promise<string> {
    const created = await http()
      .post('/admin/platform-sepa/remittances')
      .set(admin())
      .send({ name, collectionDate: futureCollectionDate(10), tenantIds: [tenantId] });
    expect(created.status).toBe(201);
    return created.body.id as string;
  }

  async function confirmToday(id: string, body: Record<string, unknown> = {}) {
    await db.platformSepaRemittance.update({
      where: { id },
      data: { collectionDate: new Date(`${madridToday()}T00:00:00Z`) },
    });
    return http().post(`/admin/platform-sepa/remittances/${id}/confirm`).set(admin()).send(body);
  }

  async function itemOf(remittanceId: string) {
    return db.platformSepaRemittanceItem.findFirstOrThrow({ where: { remittanceId } });
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.platformSepaSettings.deleteMany({});
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await db.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin SEPA', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte SEPA', role: 'support' },
    });
    app = await createTestApp();
    remittances = app.get(PlatformSepaRemittanceService);
    adminToken = await login(ADMIN_EMAIL);
    supportToken = await login(SUPPORT_EMAIL);
    await http().put('/admin/platform-sepa/settings').set(admin()).send(settingsBody()).expect(200);
  });

  afterAll(async () => {
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.platformSepaSettings.deleteMany({});
    await db.$disconnect();
    await app.close();
    await cleanupTestTenants();
  });

  it('desactivada: no se firma; desactivar con domiciliados pide confirmación y los pasa a pago manual', async () => {
    const t = await sepaTenant('sepa-rev-disable', new Date(Date.now() + 40 * DAY));

    // Activar sin domicilio del acreedor no sirve de nada: 400.
    const noAddress = await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send(settingsBody({ creditorAddress: '', creditorPostalCode: '', creditorCity: '' }));
    expect(noAddress.status).toBe(400);
    expect(noAddress.body.code).toBe('creditor_address_required');

    // Desactivar con tenants domiciliados: 409 con la lista.
    const conflict = await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send(settingsBody({ enabled: false, creditorIban: undefined }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('sepa_tenants_affected');
    expect(conflict.body.details.tenants.map((x: { tenantId: string }) => x.tenantId)).toContain(
      t.tenantId,
    );

    const ok = await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send(settingsBody({ enabled: false, creditorIban: undefined, confirmDisable: true }));
    expect(ok.status).toBe(200);
    expect(ok.body.enabled).toBe(false);
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.billingMode).toBe('manual');

    // Con la domiciliación desactivada no se puede firmar.
    const other = await registerVerifiedUser(app, 'sepa-rev-nosign');
    const terms = await http()
      .get('/settings/saas-billing/sepa-mandate/terms')
      .set({ Authorization: `Bearer ${other.accessToken}` });
    expect(terms.body).toMatchObject({ available: false, unavailableReason: 'disabled' });
    const sign = await http()
      .post('/settings/saas-billing/sepa-mandate')
      .set({ Authorization: `Bearer ${other.accessToken}` })
      .send(platformMandateBody('ES9121000418450200051332'));
    expect(sign.status).toBe(400);
    expect(sign.body.code).toBe('platform_sepa_not_available');

    await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send(settingsBody({ creditorIban: undefined }))
      .expect(200);
  });

  it('dado de baja no firma; BIC fuera del patrón ISO; varias firmas a la vez dejan un solo mandato activo', async () => {
    const gone = await registerVerifiedUser(app, 'sepa-rev-gone');
    await db.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
    const res = await http()
      .post('/settings/saas-billing/sepa-mandate')
      .set({ Authorization: `Bearer ${gone.accessToken}` })
      .send(platformMandateBody('ES9121000418450200051332'));
    // El guard de estado del tenant (área «comunes») puede cortarlo antes con 403.
    expect([400, 403]).toContain(res.status);

    const t = await registerVerifiedUser(app, 'sepa-rev-bic');
    const auth = { Authorization: `Bearer ${t.accessToken}` };
    const badBic = await http()
      .post('/settings/saas-billing/sepa-mandate')
      .set(auth)
      .send(platformMandateBody('ES9121000418450200051332', 'BBVAES00'));
    expect(badBic.status).toBe(400);

    const many = await Promise.all(
      Array.from({ length: 6 }, () =>
        http()
          .post('/settings/saas-billing/sepa-mandate')
          .set(auth)
          .send(platformMandateBody('ES9121000418450200051332')),
      ),
    );
    expect(many.some((r) => r.status === 200)).toBe(true);
    const active = await db.platformSepaMandate.count({
      where: { tenantId: t.tenantId, status: 'active' },
    });
    expect(active).toBe(1);
  });

  it('soporte no descarga el fichero; la vista previa no escribe; tres cuotas vencidas van en un adeudo', async () => {
    const t = await sepaTenant('sepa-rev-three', new Date(Date.now() - 70 * DAY));
    // Un mandato de 37 meses sin adeudos: la vista previa lo enseña caducado pero no lo marca.
    const old = await sepaTenant('sepa-rev-old', new Date(Date.now() + 3 * DAY));
    await db.platformSepaMandate.updateMany({
      where: { tenantId: old.tenantId, status: 'active' },
      data: { signedAt: new Date(Date.now() - 37 * 31 * DAY), lastCollectedAt: null },
    });

    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(support());
    expect(preview.status).toBe(200);
    const row = preview.body.eligible.find((e: { tenantId: string }) => e.tenantId === t.tenantId);
    expect(row.periods).toBe(3);
    expect(row.installments).toHaveLength(3);
    expect(
      preview.body.withoutMandate.find((w: { tenantId: string }) => w.tenantId === old.tenantId),
    ).toMatchObject({ expiredMandate: true });
    const oldMandate = await db.platformSepaMandate.findFirstOrThrow({
      where: { tenantId: old.tenantId },
    });
    expect(oldMandate.status).toBe('active');

    const id = await remittanceFor(t.tenantId, 'Tres cuotas');
    const item = await itemOf(id);
    expect(item.periods).toBe(3);
    expect(item.amount).toBe(Math.round(row.amount * 100));

    // El fichero lleva los IBAN completos: soporte, 403; superadmin, 200 (descifrado).
    await http().get(`/admin/platform-sepa/remittances/${id}/xml`).set(support()).expect(403);
    const xml = await http().get(`/admin/platform-sepa/remittances/${id}/xml`).set(admin());
    expect(xml.status).toBe(200);
    expect(xml.body.xml).toContain('<NbOfTxs>1</NbOfTxs>');
    const stored = await db.platformSepaRemittance.findUniqueOrThrow({ where: { id } });
    expect(stored.xml?.startsWith('enc:')).toBe(true);

    // Confirmar antes del día del cargo: 400.
    const early = await http()
      .post(`/admin/platform-sepa/remittances/${id}/confirm`)
      .set(admin())
      .send({});
    expect(early.status).toBe(400);
    expect(early.body.code).toBe('collection_date_not_reached');

    const before = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    const confirm = await confirmToday(id);
    expect(confirm.status).toBe(200);
    const after = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    // Tres meses pagados de una vez.
    const months =
      (after.currentPeriodEnd.getUTCFullYear() - before.currentPeriodEnd.getUTCFullYear()) * 12 +
      after.currentPeriodEnd.getUTCMonth() -
      before.currentPeriodEnd.getUTCMonth();
    expect(months).toBe(3);
    const payment = await db.tenantSubscriptionPayment.findFirstOrThrow({
      where: { tenantId: t.tenantId, provider: 'sepa' },
    });
    // El cobro va fechado el día del cargo (en hora de España: confirmada de
    // madrugada, la hora del pago es la de la confirmación, no una futura).
    expect(madridToday(0, payment.paidAt!)).toBe(madridToday());
    expect(payment.paidAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('rechazados al confirmar no se registran; dos devoluciones seguidas sacan al tenant de las remesas', async () => {
    const t = await sepaTenant('sepa-rev-twice', new Date(Date.now() - 20 * DAY));
    const first = await remittanceFor(t.tenantId, 'Primera');
    const firstItem = await itemOf(first);
    // El banco lo rechaza al presentarlo: no hay pago.
    const confirm = await confirmToday(first, { rejectedItemIds: [firstItem.id] });
    expect(confirm.status).toBe(200);
    const rejected = await db.platformSepaRemittanceItem.findUniqueOrThrow({
      where: { id: firstItem.id },
    });
    expect(rejected.itemStatus).toBe('bounced');
    expect(rejected.paymentId).toBeNull();
    expect(
      await db.tenantSubscriptionPayment.count({
        where: { tenantId: t.tenantId, provider: 'sepa' },
      }),
    ).toBe(0);

    // El reintento lleva -R1, se cobra y el banco lo devuelve: fuera de las remesas.
    const retry = await remittanceFor(t.tenantId, 'Reintento');
    const retryItem = await itemOf(retry);
    expect(retryItem.endToEndId.endsWith('-R1')).toBe(true);
    expect((await confirmToday(retry)).status).toBe(200);
    await http()
      .post(`/admin/platform-sepa/remittance-items/${retryItem.id}/bounce`)
      .set(admin())
      .send({ reason: 'AM04' })
      .expect(200);
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.sepaExcludedAt).not.toBeNull();
    expect(sub.status).toBe('past_due');

    // Cuenta como impago normal: no «espera remesa».
    const due = await subscriptionDueOf(app.get(PrismaAdminService), t.tenantId);
    expect(due?.overdue?.pendingAmount).toBeGreaterThan(0);
    expect(due?.overdue?.collecting).toBeNull();

    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(admin());
    expect(
      preview.body.excluded.find((e: { tenantId: string }) => e.tenantId === t.tenantId),
    ).toMatchObject({ reason: 'excluded_after_bounces' });

    // Sin adeudo en el banco, puede pagar lo impagado con tarjeta (pago suelto,
    // sin guardar la tarjeta: la cuota la sigue cobrando la remesa).
    await http()
      .put('/admin/platform-redsys/settings')
      .set(admin())
      .send({
        merchantCode: '999008881',
        terminal: '1',
        secretKey: 'sq7HjrUOBfKmC576ILgskD5srU870gJ7',
        environment: 'test',
        enabled: true,
        cardOnFileEnabled: true,
      })
      .expect(200);
    const card = await http()
      .get('/settings/saas-billing/redsys')
      .set({ Authorization: `Bearer ${t.accessToken}` });
    expect(card.status).toBe(200);
    expect(card.body).toMatchObject({ available: true, sepaArrears: true });
    expect(card.body.cardOnFileAvailable).toBe(false);
    expect(card.body.maxMonths).toBe(due!.overdue!.installments.length);
    await db.platformRedsysSettings.deleteMany({});

    await http()
      .post(`/admin/platform-sepa/tenants/${t.tenantId}/reinclude`)
      .set(support())
      .expect(403);
    await http()
      .post(`/admin/platform-sepa/tenants/${t.tenantId}/reinclude`)
      .set(admin())
      .expect(200);
    const back = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(back.sepaExcludedAt).toBeNull();
  });

  it('una devolución fuera de orden no deja al tenant fuera de todas las remesas', async () => {
    const t = await sepaTenant('sepa-rev-order', new Date(Date.now() - 25 * DAY));
    const a = await remittanceFor(t.tenantId, 'Cuota A');
    expect((await confirmToday(a)).status).toBe(200);
    const b = await remittanceFor(t.tenantId, 'Cuota B');
    expect((await confirmToday(b)).status).toBe(200);
    const itemA = await itemOf(a);
    const itemB = await itemOf(b);
    await http()
      .post(`/admin/platform-sepa/remittance-items/${itemA.id}/bounce`)
      .set(admin())
      .send({})
      .expect(200);
    // El fin de periodo vuelve a coincidir con el periodo del adeudo B, ya cobrado.
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { currentPeriodEnd: itemB.periodCovered },
    });
    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(admin());
    const row = preview.body.eligible.find((e: { tenantId: string }) => e.tenantId === t.tenantId);
    expect(row).toBeTruthy();
    expect(row.retry).toBe(true);
    const again = await remittanceFor(t.tenantId, 'Otra vez B');
    expect((await itemOf(again)).endToEndId.endsWith('-R1')).toBe(true);
  });

  it('el adeudo sale de la remesa al pasar a pago manual, al pagar por otra vía y al dar de baja', async () => {
    const make = async (label: string) => {
      const t = await sepaTenant(label, new Date(Date.now() + 3 * DAY));
      const id = await remittanceFor(t.tenantId, `Remesa ${label}`);
      return { t, id };
    };
    const manual = await make('sepa-rev-manual');
    await http()
      .post(`/admin/tenants/${manual.t.tenantId}/billing-mode`)
      .set(admin())
      .send({ mode: 'manual' })
      .expect(200);
    const r1 = await db.platformSepaRemittance.findUniqueOrThrow({ where: { id: manual.id } });
    expect(r1.status).toBe('cancelled');
    expect((await itemOf(manual.id)).itemStatus).toBe('cancelled');

    const paid = await make('sepa-rev-paid');
    await http()
      .post(`/admin/tenants/${paid.t.tenantId}/saas-payments/manual`)
      .set(admin())
      .send({ provider: 'bank_transfer', amount: 95.59, currency: 'EUR', durationMonths: 1 })
      .expect(201);
    expect((await itemOf(paid.id)).itemStatus).toBe('cancelled');

    const gone = await make('sepa-rev-cancel');
    await http()
      .post(`/admin/tenants/${gone.t.tenantId}/cancel`)
      .set(admin())
      .send({ reason: 'Se va', churnReason: 'price', effective: 'now' })
      .expect((r) => expect([200, 201]).toContain(r.status));
    const goneItem = await itemOf(gone.id);
    expect(goneItem.itemStatus).toBe('cancelled');
    expect(goneItem.removedReason).toBeTruthy();
  });

  it('un cupón del 100 % salda la cuota sin adeudo: el periodo avanza y el uso cuenta', async () => {
    const t = await sepaTenant('sepa-rev-free', new Date(Date.now() - 2 * DAY));
    const coupon = await db.platformCoupon.create({
      data: {
        code: `GRATIS-${t.tenantId.slice(-6)}`,
        discountType: 'percentage',
        discountValue: 100,
        durationMonths: 3,
      },
    });
    await assignPlatformCoupon(db, t.tenantId, coupon.id, 3);
    const before = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(admin());
    expect(
      preview.body.excluded.find((e: { tenantId: string }) => e.tenantId === t.tenantId),
    ).toMatchObject({ reason: 'zero_amount' });
    await remittances.settleFreeInstallments();
    const after = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: t.tenantId },
    });
    expect(after.currentPeriodEnd.getTime()).toBeGreaterThan(before.currentPeriodEnd.getTime());
    // Un canje por tenant: las cuotas que salda no gastan usos (decisión 3).
    expect(
      await db.platformCouponRedemption.count({
        where: { couponId: coupon.id, tenantId: t.tenantId },
      }),
    ).toBe(1);
    expect(
      (await db.platformCoupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount,
    ).toBe(1);
    expect(after.couponStartsAt).not.toBeNull();
    const payment = await db.tenantSubscriptionPayment.findFirstOrThrow({
      where: { tenantId: t.tenantId, provider: 'coupon' },
    });
    expect(Number(payment.amount)).toBe(0);
    expect(await db.platformSepaRemittanceItem.count({ where: { tenantId: t.tenantId } })).toBe(0);
  });

  it('un extra pagado a mano por adelantado no entra en el adeudo hasta su fecha de cobro', async () => {
    const t = await sepaTenant('sepa-rev-prepaid', new Date(Date.now() + 3 * DAY));
    const addon = await db.subscriptionAddon.create({
      data: {
        slug: `prepaid-${t.tenantId.slice(-8)}`,
        name: 'Extra pagado por adelantado',
        priceMonthly: 15,
      },
    });
    await db.tenantSubscriptionAddon.create({
      data: {
        tenantId: t.tenantId,
        addonId: addon.id,
        priceMonthly: 15,
        quantity: 1,
        billingMode: 'manual',
        // Pagado a mano hasta dentro de dos meses.
        nextChargeAt: new Date(Date.now() + 60 * DAY),
      },
    });
    const due = await subscriptionDueOf(app.get(PrismaAdminService), t.tenantId, new Date(), {
      forceMonthly: true,
    });
    const addonLine = due!.periodLines.find((l) => l.kind === 'addon')!;
    expect(addonLine).toBeTruthy();
    // La cuota de hoy sin el extra; la de dentro de tres meses, con él.
    expect(due!.nextCharge!.total).toBe(
      Math.round((due!.periodGross - addonLine.amount) * 100) / 100,
    );
    expect(due!.chargeSchedule[3]!.gross).toBe(due!.periodGross);

    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(admin());
    const row = preview.body.eligible.find((e: { tenantId: string }) => e.tenantId === t.tenantId);
    expect(row.amount).toBe(due!.nextCharge!.total);
    await db.subscriptionAddon.delete({ where: { id: addon.id } });
  });

  it('anonimizar conserva la prueba del mandato sin enseñarla y la tarea diaria la borra a los 14 meses', async () => {
    const t = await sepaTenant('sepa-rev-anon', new Date(Date.now() + 3 * DAY));
    const collected = new Date(Date.now() - 30 * DAY);
    await db.platformSepaMandate.updateMany({
      where: { tenantId: t.tenantId, status: 'active' },
      data: { lastCollectedAt: collected, sequenceType: 'RCUR' },
    });
    // Un adeudo en una remesa sin confirmar.
    const remId = await remittanceFor(t.tenantId, 'Antes de anonimizar');

    const preview = await http()
      .get(`/admin/tenants/${t.tenantId}/anonymize-preview`)
      .set(admin())
      .expect(200);
    const codes = (preview.body.warnings as { code: string }[]).map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['sepa_pending_debit', 'sepa_evidence_retained']));

    await http()
      .post(`/admin/tenants/${t.tenantId}/anonymize`)
      .set(admin())
      .send({ reason: 'baja RGPD', ...(await anonymizeNow(db, t.tenantId)) })
      .expect(200);
    const item = await itemOf(remId);
    expect(item.itemStatus).not.toBe('pending');

    const mandate = await db.platformSepaMandate.findFirstOrThrow({
      where: { tenantId: t.tenantId },
      orderBy: { createdAt: 'desc' },
    });
    expect(mandate.status).toBe('cancelled');
    expect(mandate.documentText).not.toBeNull();
    expect(mandate.ibanEncrypted).not.toBe('');
    expect(mandate.evidencePurgeAfter).not.toBeNull();

    // En la ficha: sin el titular y con hasta cuándo se guarda.
    const list = await http().get(`/admin/tenants/${t.tenantId}/sepa-mandates`).set(admin());
    expect(list.status).toBe(200);
    expect(list.body[0].signedByName).toBeNull();
    expect(list.body[0].evidenceRetainedUntil).toBeTruthy();
    // El PDF solo con motivo (y solo superadmin).
    const noReason = await http()
      .get(`/admin/tenants/${t.tenantId}/sepa-mandate/document?mandateId=${mandate.id}`)
      .set(admin());
    expect(noReason.status).toBe(400);
    expect(noReason.body.code).toBe('evidence_reason_required');
    await http()
      .get(
        `/admin/tenants/${t.tenantId}/sepa-mandate/document?mandateId=${mandate.id}&reason=reclamacion`,
      )
      .set(support())
      .expect(403);

    // Ficheros: uno en claro se cifra; el de hace más de 14 meses se borra.
    const plain = await db.platformSepaRemittance.create({
      data: {
        name: 'Antigua en claro',
        messageId: `OLD-${t.tenantId.slice(-8)}`,
        collectionDate: new Date(Date.now() - 20 * DAY),
        status: 'confirmed',
        xml: '<Document>ES9121000418450200051332</Document>',
      },
    });
    const old = await db.platformSepaRemittance.create({
      data: {
        name: 'De hace 15 meses',
        messageId: `OLD2-${t.tenantId.slice(-8)}`,
        collectionDate: new Date(Date.now() - 460 * DAY),
        status: 'confirmed',
        xml: 'enc:xxx',
      },
    });
    const retention = app.get(PlatformSepaRetentionService);
    // Antes de los 14 meses, la prueba sigue.
    await retention.run(new Date());
    expect(
      (await db.platformSepaMandate.findUniqueOrThrow({ where: { id: mandate.id } }))
        .evidencePurgedAt,
    ).toBeNull();
    expect(
      (await db.platformSepaRemittance.findUniqueOrThrow({ where: { id: plain.id } })).xml,
    ).toMatch(/^enc:/);
    const oldAfter = await db.platformSepaRemittance.findUniqueOrThrow({ where: { id: old.id } });
    expect(oldAfter.xml).toBeNull();
    expect(oldAfter.xmlPurgedAt).not.toBeNull();

    // Pasados los 14 meses, se borra.
    await retention.run(new Date(mandate.evidencePurgeAfter!.getTime() + DAY));
    const purged = await db.platformSepaMandate.findUniqueOrThrow({ where: { id: mandate.id } });
    expect(purged.evidencePurgedAt).not.toBeNull();
    expect(purged.ibanEncrypted).toBe('');
    expect(purged.documentText).toBeNull();
    expect(purged.signatureImage).toBeNull();
    expect(purged.typedSignature).toBeNull();
    const gone = await http()
      .get(
        `/admin/tenants/${t.tenantId}/sepa-mandate/document?mandateId=${mandate.id}&reason=x12345`,
      )
      .set(admin());
    expect(gone.status).toBe(404);
    expect(gone.body.code).toBe('mandate_evidence_purged');
    await db.platformSepaRemittance.deleteMany({ where: { id: { in: [plain.id, old.id] } } });
  });
});
