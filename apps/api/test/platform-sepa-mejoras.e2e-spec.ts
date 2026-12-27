import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformSepaMandateService } from '../src/modules/billing-saas/platform-sepa/platform-sepa-mandate.service';
import { PlatformSepaRemittanceService } from '../src/modules/billing-saas/platform-sepa/platform-sepa-remittance.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridToday } from './helpers/madrid-date';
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

const ADMIN_EMAIL = 'admin-platform-sepa-mejoras@storageos.local';
const SUPPORT_EMAIL = 'support-platform-sepa-mejoras@storageos.local';
const DAY = 24 * 3600 * 1000;

/** Respuesta del banco (pain.002) con el estado de cada adeudo. */
function pain002(
  messageId: string,
  txs: { endToEndId: string; status: 'RJCT' | 'ACCP'; code?: string }[],
): string {
  const tx = txs
    .map(
      (t) => `
        <TxInfAndSts>
          <OrgnlEndToEndId>${t.endToEndId}</OrgnlEndToEndId>
          <TxSts>${t.status}</TxSts>
          ${t.code ? `<StsRsnInf><Rsn><Cd>${t.code}</Cd></Rsn></StsRsnInf>` : ''}
        </TxInfAndSts>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.03">
  <CstmrPmtStsRpt>
    <GrpHdr><MsgId>RESP-1</MsgId><CreDtTm>2027-01-01T10:00:00</CreDtTm></GrpHdr>
    <OrgnlGrpInfAndSts>
      <OrgnlMsgId>${messageId}</OrgnlMsgId>
      <OrgnlMsgNmId>pain.008.001.02</OrgnlMsgNmId>
      <GrpSts>PART</GrpSts>
    </OrgnlGrpInfAndSts>
    <OrgnlPmtInfAndSts>
      <OrgnlPmtInfId>PMT-1-FRST</OrgnlPmtInfId>${tx}
    </OrgnlPmtInfAndSts>
  </CstmrPmtStsRpt>
</Document>`;
}

/**
 * Mejoras de «Cuenta SEPA» y «Remesas SEPA» (2026-12): resultado del banco por
 * adeudo (pain.002), «No incluidos y por qué» con desglose, remesa automática
 * por lotes y con margen (avisos y «Hoy»), cambio de cuenta con un adeudo en
 * curso, próximo adeudo del tenant, pedir cuenta nueva y aviso de caducidad.
 */
describe('Platform SEPA — mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let adminToken: string;
  let supportToken: string;
  let remittances: PlatformSepaRemittanceService;
  let mandates: PlatformSepaMandateService;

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

  async function remittanceFor(tenantIds: string[], name: string): Promise<string> {
    const created = await http()
      .post('/admin/platform-sepa/remittances')
      .set(admin())
      .send({ name, collectionDate: futureCollectionDate(10), tenantIds });
    expect(created.status).toBe(201);
    return created.body.id as string;
  }

  async function collectToday(id: string): Promise<void> {
    await db.platformSepaRemittance.update({
      where: { id },
      data: { collectionDate: new Date(`${madridToday()}T00:00:00Z`) },
    });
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
    mandates = app.get(PlatformSepaMandateService);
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

  it('vista previa: no incluidos y por qué, desglose del importe y reintento con el motivo de la devolución', async () => {
    const paying = await sepaTenant('sepa-mej-paying', new Date(Date.now() - 2 * DAY));
    const exempt = await sepaTenant('sepa-mej-exempt', new Date(Date.now() - 2 * DAY));
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { billingExempt: true } });
    const gone = await sepaTenant('sepa-mej-gone', new Date(Date.now() - 2 * DAY));
    await db.tenant.update({ where: { id: gone.tenantId }, data: { status: 'cancelled' } });
    const promise = await sepaTenant('sepa-mej-promise', new Date(Date.now() - 2 * DAY));
    await db.platformPaymentPromise.create({
      data: {
        tenantId: promise.tenantId,
        until: new Date(Date.now() + 10 * DAY),
        reason: 'Paga la semana que viene',
      },
    });
    const bounced = await sepaTenant('sepa-mej-bounced', new Date(Date.now() - 2 * DAY));

    // Una devolución con su código: el reintento lo enseña.
    const id = await remittanceFor([bounced.tenantId], 'Para devolver');
    await collectToday(id);
    await http()
      .post(`/admin/platform-sepa/remittances/${id}/confirm`)
      .set(admin())
      .send({})
      .expect(200);
    const item = await db.platformSepaRemittanceItem.findFirstOrThrow({
      where: { remittanceId: id },
    });
    await http()
      .post(`/admin/platform-sepa/remittance-items/${item.id}/bounce`)
      .set(admin())
      .send({ returnCode: 'AM04', reason: 'Sin fondos' })
      .expect(200);
    const after = await db.platformSepaRemittanceItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.returnCode).toBe('AM04');
    expect(after.bounceReason).toBe('AM04 · Saldo insuficiente · Sin fondos');
    const detail = await http().get(`/admin/platform-sepa/remittances/${id}`).set(admin());
    expect(detail.body.items[0].returnCode).toBe('AM04');

    const preview = await http().post('/admin/platform-sepa/remittances/preview').set(support());
    expect(preview.status).toBe(200);
    const notIncluded = preview.body.notIncluded as { tenantId: string; reason: string }[];
    const reasonOf = (tenantId: string) => notIncluded.find((x) => x.tenantId === tenantId)?.reason;
    expect(reasonOf(exempt.tenantId)).toBe('exempt');
    expect(reasonOf(gone.tenantId)).toBe('tenant_cancelled');
    expect(reasonOf(promise.tenantId)).toBe('payment_promise');

    const row = preview.body.eligible.find(
      (e: { tenantId: string }) => e.tenantId === paying.tenantId,
    );
    expect(row.ibanLast4).toBe('1332');
    expect(row.retry).toBe(false);
    const lines = row.breakdown.lines as { amount: number }[];
    const sum = lines.reduce((s, l) => s + l.amount, 0) - row.breakdown.couponDiscount;
    expect(Math.round(sum * 100)).toBe(Math.round(row.amount * 100));
    expect(row.breakdown.total).toBe(row.amount);
    expect(row.breakdown.vatAmount).toBeGreaterThan(0);

    const retry = preview.body.eligible.find(
      (e: { tenantId: string }) => e.tenantId === bounced.tenantId,
    );
    expect(retry.retry).toBe(true);
    expect(retry.lastBounceReason).toContain('AM04');
  });

  it('respuesta del banco: vista previa, rechazo y aceptado confirmando a la vez, y devolución después', async () => {
    const a = await sepaTenant('sepa-mej-bank-a', new Date(Date.now() - 2 * DAY));
    const b = await sepaTenant('sepa-mej-bank-b', new Date(Date.now() - 2 * DAY));
    const id = await remittanceFor([a.tenantId, b.tenantId], 'Respuesta del banco');
    const rem = await db.platformSepaRemittance.findUniqueOrThrow({ where: { id } });
    const items = await db.platformSepaRemittanceItem.findMany({ where: { remittanceId: id } });
    const itemA = items.find((i) => i.tenantId === a.tenantId)!;
    const itemB = items.find((i) => i.tenantId === b.tenantId)!;
    const file = pain002(rem.messageId, [
      { endToEndId: itemA.endToEndId, status: 'RJCT', code: 'AM04' },
      { endToEndId: itemB.endToEndId, status: 'ACCP' },
    ]);

    // No es un pain.002: 400. Soporte no puede.
    const bad = await http()
      .post('/admin/platform-sepa/remittances/bank-response/preview')
      .set(admin())
      .send({ content: '<Document>nada que ver aquí</Document>' });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_pain002');
    await http()
      .post('/admin/platform-sepa/remittances/bank-response/preview')
      .set(support())
      .send({ content: file })
      .expect(403);

    // Antes del cargo: no se puede confirmar a la vez. Un fichero grande (más de
    // los 100 KB del resto de la API) también entra.
    const early = await http()
      .post('/admin/platform-sepa/remittances/bank-response/preview')
      .set(admin())
      .send({ content: `${file}<!--${' '.repeat(300_000)}-->` });
    expect(early.status).toBe(200);
    expect(early.body.remittanceId).toBe(id);
    expect(early.body.counts).toMatchObject({ reject: 1, accept: 1 });
    expect(early.body.canConfirm).toBe(false);
    const rowA = early.body.rows.find((r: { itemId: string }) => r.itemId === itemA.id);
    expect(rowA).toMatchObject({ action: 'reject', code: 'AM04' });
    expect(rowA.reason).toContain('Saldo insuficiente');
    // La vista previa no escribe.
    expect(
      (await db.platformSepaRemittanceItem.findUniqueOrThrow({ where: { id: itemA.id } }))
        .itemStatus,
    ).toBe('pending');

    await collectToday(id);
    const ready = await http()
      .post('/admin/platform-sepa/remittances/bank-response/preview')
      .set(admin())
      .send({ content: file });
    expect(ready.body.canConfirm).toBe(true);

    const applied = await http()
      .post('/admin/platform-sepa/remittances/bank-response')
      .set(admin())
      .send({ content: file, filename: 'respuesta.xml', confirmAccepted: true });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ rejected: 1, accepted: 1, confirmed: true });
    const afterA = await db.platformSepaRemittanceItem.findUniqueOrThrow({
      where: { id: itemA.id },
    });
    expect(afterA.itemStatus).toBe('bounced');
    expect(afterA.returnCode).toBe('AM04');
    expect(afterA.paymentId).toBeNull();
    const afterB = await db.platformSepaRemittanceItem.findUniqueOrThrow({
      where: { id: itemB.id },
    });
    expect(afterB.itemStatus).toBe('collected');
    const remAfter = await db.platformSepaRemittance.findUniqueOrThrow({ where: { id } });
    expect(remAfter.status).toBe('confirmed');
    expect(remAfter.bankResponseAt).not.toBeNull();

    // El mismo fichero otra vez: no hace nada dos veces.
    const again = await http()
      .post('/admin/platform-sepa/remittances/bank-response')
      .set(admin())
      .send({ content: file });
    expect(again.body).toMatchObject({ rejected: 0, returned: 0 });

    // Días después, el banco devuelve el de B (MD06): se deshace el cobro.
    const returns = pain002(rem.messageId, [
      { endToEndId: itemB.endToEndId, status: 'RJCT', code: 'MD06' },
    ]);
    const prev = await http()
      .post('/admin/platform-sepa/remittances/bank-response/preview')
      .set(admin())
      .send({ content: returns });
    expect(prev.body.rows[0]).toMatchObject({ action: 'return', code: 'MD06' });
    const ret = await http()
      .post('/admin/platform-sepa/remittances/bank-response')
      .set(admin())
      .send({ content: returns });
    expect(ret.body.returned).toBe(1);
    const returnedB = await db.platformSepaRemittanceItem.findUniqueOrThrow({
      where: { id: itemB.id },
    });
    expect(returnedB.itemStatus).toBe('bounced');
    expect(returnedB.returnCode).toBe('MD06');
    expect(returnedB.bounceReason).toContain('El titular pidió la devolución');
  });

  it('remesa automática: días del mes, solo cuotas vencidas para el cargo, aviso con la fecha límite y recordatorio el último día', async () => {
    const due = await sepaTenant('sepa-mej-auto-due', new Date(Date.now() - 2 * DAY));
    // Vence después de la primera fecha de cobro posible: espera al siguiente lote.
    // Con el preaviso y los festivos esa fecha llega a estar a 9 días.
    const later = await sepaTenant('sepa-mej-auto-later', new Date(Date.now() + 12 * DAY));

    // Los días se guardan limpios.
    const saved = await http()
      .put('/admin/platform-sepa/settings')
      .set(admin())
      .send(
        settingsBody({ creditorIban: undefined, autoPrepare: true, autoPrepareDays: [15, 1, 15] }),
      );
    expect(saved.status).toBe(200);
    expect(saved.body.autoPrepareDays).toEqual([1, 15]);

    // Un día que no toca: no se prepara nada.
    const today = madridToday();
    const dayOfMonth = Number(today.slice(8, 10));
    const otherDay = dayOfMonth === 1 ? 2 : 1;
    await db.platformSepaSettings.updateMany({ data: { autoPrepareDays: [otherDay] } });
    const skipped = await remittances.autoPrepare(new Date());
    expect(skipped.prepared).toBeNull();

    // Cada día (sin días elegidos): se prepara solo con la cuota ya vencida.
    await db.platformSepaSettings.updateMany({ data: { autoPrepareDays: [] } });
    const before = new Date();
    const run = await remittances.autoPrepare(new Date());
    expect(run.prepared).not.toBeNull();
    const items = await db.platformSepaRemittanceItem.findMany({
      where: { remittanceId: run.prepared! },
    });
    expect(items.map((i) => i.tenantId)).toContain(due.tenantId);
    expect(items.map((i) => i.tenantId)).not.toContain(later.tenantId);
    const notice = await db.superAdminNotification.findFirst({
      where: { type: 'platform_sepa.remittance_prepared', createdAt: { gte: before } },
      orderBy: { createdAt: 'desc' },
    });
    expect(notice?.body).toContain('como tarde el');

    // «Hoy»: la remesa sale; aún no es el último día (no urgente).
    const todayDto = await http().get('/admin/today?fresh=1').set(admin());
    expect(todayDto.status).toBe(200);
    const inToday = todayDto.body.sepaRemittances.find(
      (r: { id: string }) => r.id === run.prepared,
    );
    expect(inToday).toMatchObject({ state: 'waiting', downloaded: false });

    // El cargo es mañana y no se ha descargado: recordatorio (una vez) y «Hoy» lo pide.
    const tomorrow = new Date(new Date(`${today}T00:00:00Z`).getTime() + DAY);
    await db.platformSepaRemittance.update({
      where: { id: run.prepared! },
      data: { collectionDate: tomorrow },
    });
    const second = await remittances.autoPrepare(new Date());
    expect(second.reminded).toBeGreaterThanOrEqual(1);
    const reminder = await db.superAdminNotification.findFirst({
      where: { type: 'platform_sepa.upload_reminder', link: { contains: run.prepared! } },
    });
    expect(reminder).not.toBeNull();
    expect((await remittances.autoPrepare(new Date())).reminded).toBe(0);
    const urgent = await http().get('/admin/today?fresh=1').set(admin());
    expect(
      urgent.body.sepaRemittances.find((r: { id: string }) => r.id === run.prepared).state,
    ).toBe('upload');

    // Descargar el fichero lo da por subido.
    await http()
      .get(`/admin/platform-sepa/remittances/${run.prepared}/xml`)
      .set(admin())
      .expect(200);
    const listed = await http()
      .get(`/admin/platform-sepa/remittances/${run.prepared}`)
      .set(admin());
    expect(listed.body.fileDownloadedAt).not.toBeNull();
    expect(listed.body.uploadDeadline).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await db.platformSepaSettings.updateMany({ data: { autoPrepare: false } });
    await http().post(`/admin/platform-sepa/remittances/${run.prepared}/cancel`).set(admin());
  });

  it('cambio de cuenta con un adeudo en curso (no queda huérfano), próximo adeudo del tenant y pedir cuenta nueva', async () => {
    const t = await sepaTenant('sepa-mej-change', new Date(Date.now() - 2 * DAY));
    const auth = { Authorization: `Bearer ${t.accessToken}` };

    const scheduled = await http().get('/settings/saas-billing/sepa-mandate/next-debit').set(auth);
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.nextDebit).toMatchObject({ status: 'scheduled', ibanLast4: '1332' });
    expect(scheduled.body.nextDebit.breakdown.total).toBe(scheduled.body.nextDebit.amount);

    const id = await remittanceFor([t.tenantId], 'Con cambio de cuenta');
    const announced = await http().get('/settings/saas-billing/sepa-mandate/next-debit').set(auth);
    expect(announced.body.nextDebit).toMatchObject({ status: 'announced' });

    const terms = await http().get('/settings/saas-billing/sepa-mandate/terms').set(auth);
    expect(terms.body.pendingDebitInfo).toMatchObject({ ibanLast4: '1332' });

    // Cambia de cuenta con el adeudo anunciado: se puede.
    const changed = await http()
      .post('/settings/saas-billing/sepa-mandate')
      .set(auth)
      .send(platformMandateBody('ES7921000813610123456789'));
    expect(changed.status).toBe(200);
    expect(changed.body.ibanLast4).toBe('6789');
    const old = await db.platformSepaMandate.findFirstOrThrow({
      where: { tenantId: t.tenantId, ibanLast4: '1332' },
    });
    expect(old.status).toBe('cancelled');
    expect(old.replacedById).toBe(changed.body.id);

    // Al confirmar, el adeudo ya anunciado se registra (con el mandato anterior).
    await collectToday(id);
    const confirmed = await http()
      .post(`/admin/platform-sepa/remittances/${id}/confirm`)
      .set(admin())
      .send({});
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.skipped ?? []).toHaveLength(0);
    const item = await db.platformSepaRemittanceItem.findFirstOrThrow({
      where: { remittanceId: id },
    });
    expect(item.itemStatus).toBe('collected');

    // Pedir cuenta nueva: correo al tenant y la fecha en su mandato.
    await http()
      .post(`/admin/platform-sepa/tenants/${t.tenantId}/request-new-account`)
      .set(support())
      .send({})
      .expect(403);
    const asked = await http()
      .post(`/admin/platform-sepa/tenants/${t.tenantId}/request-new-account`)
      .set(admin())
      .send({ message: 'Tu banco devuelve los cargos.' });
    expect(asked.status).toBe(200);
    expect(asked.body.recipients).toBeGreaterThanOrEqual(1);
    const terms2 = await http().get('/settings/saas-billing/sepa-mandate/terms').set(auth);
    expect(terms2.body.newAccountRequestedAt).not.toBeNull();
    const rows = await http().get('/admin/platform-sepa/mandates').set(admin());
    const row = rows.body.find((r: { tenantId: string }) => r.tenantId === t.tenantId);
    expect(row.newAccountRequestedAt).not.toBeNull();
    expect(row.mandateCount).toBe(2);
  });

  it('aviso de caducidad del mandato 60 días antes, una sola vez', async () => {
    const t = await sepaTenant('sepa-mej-expiry', new Date(Date.now() + 20 * DAY));
    // Firmado hace 35 meses sin cobros: caduca en ~30 días.
    const signedAt = new Date(Date.now() - (365 * 3 - 30) * DAY);
    await db.platformSepaMandate.updateMany({
      where: { tenantId: t.tenantId, status: 'active' },
      data: { signedAt, lastCollectedAt: null },
    });
    const first = await mandates.notifyExpiringMandates(new Date());
    expect(first).toBeGreaterThanOrEqual(1);
    const notice = await db.superAdminNotification.findFirst({
      where: { type: 'platform_sepa.mandate_expiring', title: { contains: 'caduca' } },
      orderBy: { createdAt: 'desc' },
    });
    expect(notice).not.toBeNull();
    const m = await db.platformSepaMandate.findFirstOrThrow({
      where: { tenantId: t.tenantId, status: 'active' },
    });
    expect(m.expiryNotifiedFor).not.toBeNull();
    const again = await mandates.notifyExpiringMandates(new Date());
    expect(again).toBe(0);

    const rows = await http().get('/admin/platform-sepa/mandates').set(admin());
    const row = rows.body.find((r: { tenantId: string }) => r.tenantId === t.tenantId);
    expect(row.expiresInDays).toBeGreaterThan(0);
    expect(row.expiresInDays).toBeLessThanOrEqual(60);
  });
});
