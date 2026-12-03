import { hash as argonHash } from '@node-rs/argon2';
import { Prisma, PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { PLATFORM_CREDITOR_ADDRESS, platformMandateBody } from './helpers/platform-sepa';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobros-mej-impago@storageos.local';
const DAY = 86_400_000;

/** Día de Madrid (YYYY-MM-DD) desplazado `days` días. */
function madridDay(days = 0): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + days * DAY));
}

/**
 * Mejoras de «Recordatorios de impago» (03-12): promesa de pago, vista previa
 * e historial del escalado, textos propios y datos fiscales antes de pagar.
 */
describe('Cobros: mejoras del impago (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let dunning: PlatformDunningService;

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Mejoras',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    dunning = app.get(PlatformDunningService);
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await db.platformDunningSettings.updateMany({
      data: { enabled: false, enabledAt: null, templates: Prisma.DbNull },
    });
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(app.getHttpServer());

  /** Activa el escalado como si llevara activado mucho tiempo (3/10/21). */
  async function enableLongAgo() {
    await http()
      .put('/admin/platform-dunning/settings')
      .set(auth())
      .send({ enabled: true, reminder1Days: 3, reminder2Days: 10, suspendDays: 21 })
      .expect(200);
    await db.platformDunningSettings.updateMany({ data: { enabledAt: new Date('2020-01-01') } });
  }

  /** Tenant operando con la cuota vencida hace `days` días (pago a mano). */
  async function debtor(prefix: string, days: number) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'active', trialEndsAt: null, trialEndedAt: new Date(Date.now() - 400 * DAY) },
    });
    const end = new Date(Date.now() - days * DAY);
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: 'past_due',
        billingMode: 'manual',
        billingCycle: 'monthly',
        stripeSubscriptionId: null,
        currentPeriodStart: new Date(end.getTime() - 30 * DAY),
        currentPeriodEnd: end,
        manualExtensionDays: 0,
      },
    });
    return owner;
  }

  const steps = async (tenantId: string) =>
    (
      await db.platformDunningEvent.findMany({
        where: { tenantId, step: { in: ['reminder_1', 'reminder_2', 'suspend'] } },
      })
    )
      .map((e) => e.step)
      .sort();

  describe('promesa de pago', () => {
    it('pausa el escalado y «Enviar recordatorio», sale en Cobros pendientes y se quita', async () => {
      await enableLongAgo();
      const t = await debtor('mejpromise', 5);
      const base = `/admin/tenants/${t.tenantId}/payment-promise`;
      // Validaciones: fecha pasada, demasiado lejos y sin motivo.
      expect(
        (
          await http()
            .put(base)
            .set(auth())
            .send({ until: madridDay(-1), reason: 'Ayer' })
        ).body.code,
      ).toBe('date_in_past');
      expect(
        (
          await http()
            .put(base)
            .set(auth())
            .send({ until: madridDay(61), reason: 'Lejos' })
        ).body.code,
      ).toBe('date_too_far');
      expect(
        (
          await http()
            .put(base)
            .set(auth())
            .send({ until: madridDay(3) })
        ).status,
      ).toBe(400);

      const set = await http()
        .put(base)
        .set(auth())
        .send({ until: madridDay(3), reason: 'Paga el viernes por transferencia' })
        .expect(200);
      expect(set.body).toMatchObject({ until: madridDay(3), expired: false });
      expect(set.body.createdByName).toBe('Admin Mejoras');

      // El escalado no le da ningún paso (le tocaba el primer recordatorio).
      const run = await dunning.runDaily();
      expect(run.paused).toBeGreaterThanOrEqual(1);
      expect(await steps(t.tenantId)).toEqual([]);

      // «Enviar recordatorio» tampoco.
      const remind = await http()
        .post(`/admin/billing/receivables/${t.tenantId}/remind`)
        .set(auth());
      expect(remind.status).toBe(409);
      expect(remind.body.code).toBe('payment_promise_active');

      // Cobros pendientes y el estado de cuenta la enseñan.
      const rec = await http().get('/admin/billing/receivables').set(auth()).expect(200);
      const item = rec.body.items.find((i: { tenantId: string }) => i.tenantId === t.tenantId);
      expect(item.promise).toMatchObject({ until: madridDay(3), reason: expect.any(String) });
      const account = await http().get(`/admin/tenants/${t.tenantId}/account`).set(auth());
      expect(account.body.promise?.until).toBe(madridDay(3));

      // El banner del tenant sigue («pago pendiente») y dice hasta qué día tiene plazo.
      const status = await http()
        .get('/settings/billing-status')
        .set({ Authorization: `Bearer ${t.accessToken}` })
        .expect(200);
      expect(status.body).toMatchObject({ pastDue: true, promiseUntil: madridDay(3) });

      // Otra promesa sustituye a la vigente; quitarla deja el historial.
      await http()
        .put(base)
        .set(auth())
        .send({ until: madridDay(5), reason: 'Lo retrasa' })
        .expect(200);
      await http().delete(base).set(auth()).expect(204);
      const list = await http().get(base).set(auth()).expect(200);
      expect(list.body.active).toBeNull();
      expect(list.body.history.map((h: { endedReason: string }) => h.endedReason).sort()).toEqual([
        'removed',
        'replaced',
      ]);
      expect((await http().delete(base).set(auth())).status).toBe(404);

      // Sin la promesa, el escalado sigue: el primer recordatorio.
      await dunning.runDaily();
      expect(await steps(t.tenantId)).toEqual(['reminder_1']);

      // Queda en el registro de acciones del super admin con su tenant.
      const audit = await db.superAdminAuditLog.findMany({
        where: {
          targetTenantId: t.tenantId,
          action: { startsWith: 'admin.billing.payment_promise' },
        },
      });
      expect(audit.length).toBe(3);
    });

    it('vencida sin pago avisa al super admin; pagada se cierra sola', async () => {
      await enableLongAgo();
      const late = await debtor('mejpromlate', 5);
      const paid = await debtor('mejprompaid', 5);
      // Promesas creadas a mano con el día ya pasado (la de «paid» vigente).
      await db.platformPaymentPromise.create({
        data: {
          tenantId: late.tenantId,
          until: new Date(`${madridDay(-1)}T00:00:00Z`),
          reason: 'Iba a pagar ayer',
        },
      });
      await db.platformPaymentPromise.create({
        data: {
          tenantId: paid.tenantId,
          until: new Date(`${madridDay(4)}T00:00:00Z`),
          reason: 'Paga la semana que viene',
        },
      });
      // «paid» paga: el periodo pasa a futuro.
      await db.tenantSubscription.update({
        where: { tenantId: paid.tenantId },
        data: { status: 'active', currentPeriodEnd: new Date(Date.now() + 20 * DAY) },
      });
      const run = await dunning.runDaily();
      expect(run.promisesExpired).toBeGreaterThanOrEqual(1);
      expect(run.promisesPaid).toBeGreaterThanOrEqual(1);
      const p1 = await db.platformPaymentPromise.findFirst({ where: { tenantId: late.tenantId } });
      expect(p1?.endedReason).toBe('expired');
      const p2 = await db.platformPaymentPromise.findFirst({ where: { tenantId: paid.tenantId } });
      expect(p2?.endedReason).toBe('paid');
      const notice = await db.superAdminNotification.findFirst({
        where: { type: 'platform_dunning.promise_expired', link: { contains: late.tenantId } },
      });
      expect(notice?.title).toContain('no ha pagado');
      // Y el escalado sigue con el que no pagó.
      expect(await steps(late.tenantId)).toEqual(['reminder_1']);
    });
  });

  describe('vista previa, historial y textos propios', () => {
    it('la vista previa no hace nada; la tarea hace lo mismo y queda en el historial con su texto', async () => {
      await enableLongAgo();
      const r1 = await debtor('mejprevr1', 5);
      const sus = await debtor('mejprevsus', 30);
      const paused = await debtor('mejprevpau', 5);
      const sub = await db.tenantSubscription.findUniqueOrThrow({
        where: { tenantId: sus.tenantId },
      });
      // Ya se le dieron los dos recordatorios: hoy toca suspender.
      await db.platformDunningEvent.createMany({
        data: [
          {
            tenantId: sus.tenantId,
            step: 'reminder_1',
            periodEnd: sub.currentPeriodEnd,
            sentAt: new Date(Date.now() - 25 * DAY),
          },
          {
            tenantId: sus.tenantId,
            step: 'reminder_2',
            periodEnd: sub.currentPeriodEnd,
            sentAt: new Date(Date.now() - 13 * DAY),
          },
        ],
      });
      await db.platformPaymentPromise.create({
        data: {
          tenantId: paused.tenantId,
          until: new Date(`${madridDay(2)}T00:00:00Z`),
          reason: 'Paga el lunes',
        },
      });

      // Textos: variable desconocida → 400; uno propio para el primer recordatorio.
      const bad = await http()
        .put('/admin/platform-dunning/templates/reminder_1')
        .set(auth())
        .send({ subject: 'Hola {nombre}', body: 'Debes {importe} ya mismo.' });
      expect(bad.status).toBe(400);
      expect(
        (await http().put('/admin/platform-dunning/templates/otro').set(auth()).send({})).status,
      ).toBe(400);
      const saved = await http()
        .put('/admin/platform-dunning/templates/reminder_1')
        .set(auth())
        .send({
          subject: 'Aviso propio para {empresa}: {importe}',
          body: 'Hola,\n\nDebes {importe} ({cuotas}).\n\n{como_pagar}\n\nSe suspenderá el {fecha_suspension}.',
        })
        .expect(200);
      expect(
        saved.body.templates.find((t: { kind: string }) => t.kind === 'reminder_1').custom.subject,
      ).toContain('Aviso propio');
      const pv = await http()
        .post('/admin/platform-dunning/templates/preview')
        .set(auth())
        .send({ kind: 'reminder_1' })
        .expect(200);
      expect(pv.body.subject).toBe('Aviso propio para Trasteros Ribera: 79,00 €');
      expect(pv.body.html).toContain('Pagar ahora');
      expect(pv.body.usingDefault).toBe(false);
      const pvDefault = await http()
        .post('/admin/platform-dunning/templates/preview')
        .set(auth())
        .send({ kind: 'reminder_2' })
        .expect(200);
      expect(pvDefault.body.usingDefault).toBe(true);
      expect(pvDefault.body.subject).toContain('Segundo aviso');

      const preview = await http().get('/admin/platform-dunning/preview').set(auth()).expect(200);
      const ids = (list: { tenantId: string }[]) => list.map((i) => i.tenantId);
      expect(preview.body.enabled).toBe(true);
      expect(ids(preview.body.reminder1)).toContain(r1.tenantId);
      expect(ids(preview.body.suspend)).toContain(sus.tenantId);
      expect(ids(preview.body.paused)).toContain(paused.tenantId);
      const item = preview.body.reminder1.find(
        (i: { tenantId: string }) => i.tenantId === r1.tenantId,
      );
      expect(item.reason).toContain('Debe');
      expect(item.recipients).toBeGreaterThanOrEqual(1);
      // No ha enviado ni suspendido nada.
      expect(await steps(r1.tenantId)).toEqual([]);
      expect((await db.tenant.findUniqueOrThrow({ where: { id: sus.tenantId } })).status).toBe(
        'active',
      );

      await dunning.runDaily();
      expect(await steps(r1.tenantId)).toEqual(['reminder_1']);
      expect((await db.tenant.findUniqueOrThrow({ where: { id: sus.tenantId } })).status).toBe(
        'suspended',
      );
      expect(await steps(paused.tenantId)).toEqual([]);

      // El correo salió con el texto propio.
      const log = await db.platformEmailLog.findFirst({
        where: { recipient: r1.email.toLowerCase(), kind: 'payment_pending' },
      });
      expect(log?.subject).toContain('Aviso propio para');

      // Historial: el recordatorio con su importe y a quién llegó.
      const hist = await http()
        .get(`/admin/platform-dunning/history?tenantId=${r1.tenantId}`)
        .set(auth())
        .expect(200);
      expect(hist.body.items).toHaveLength(1);
      expect(hist.body.items[0]).toMatchObject({ step: 'reminder_1', delivery: 'delivered' });
      expect(hist.body.items[0].amount).toBeGreaterThan(0);
      expect(hist.body.items[0].recipients[0].email).toBe(r1.email.toLowerCase());
      const susp = await http()
        .get(`/admin/platform-dunning/history?step=suspend&tenantId=${sus.tenantId}`)
        .set(auth())
        .expect(200);
      expect(susp.body.items).toHaveLength(1);
      // Paginado por cursor.
      const page = await http()
        .get('/admin/platform-dunning/history?limit=1')
        .set(auth())
        .expect(200);
      expect(page.body.items).toHaveLength(1);
      expect(page.body.nextCursor).toEqual(expect.any(String));

      // Restaurar vuelve al de por defecto.
      const restored = await http()
        .delete('/admin/platform-dunning/templates/reminder_1')
        .set(auth())
        .expect(200);
      expect(
        restored.body.templates.find((t: { kind: string }) => t.kind === 'reminder_1').custom,
      ).toBeNull();
    });
  });

  describe('datos fiscales antes de pagar', () => {
    it('la orden SEPA pide razón social, NIF y domicilio; «Pedir datos» con enfriamiento', async () => {
      await http()
        .put('/admin/platform-sepa/settings')
        .set(auth())
        .send({
          creditorName: 'TrasterOS SL',
          ...PLATFORM_CREDITOR_ADDRESS,
          creditorId: 'ES23ZZZ47690558N',
          creditorIban: 'ES9121000418450200051332',
          creditorBic: 'BBVAESMMXXX',
          enabled: true,
        })
        .expect(200);
      const owner = await registerVerifiedUser(app, 'mejfiscal');
      const tenantAuth = { Authorization: `Bearer ${owner.accessToken}` };
      const prev = process.env.E2E_SKIP_READINESS;
      process.env.E2E_SKIP_READINESS = 'false';
      try {
        const blocked = await http()
          .post('/settings/saas-billing/sepa-mandate')
          .set(tenantAuth)
          .send(platformMandateBody('ES9121000418450200051332', 'BBVAESMMXXX'));
        expect(blocked.status).toBe(400);
        expect(blocked.body.code).toBe('billing_details_required');
        expect(blocked.body.details.missing).toEqual(expect.arrayContaining(['Razón social']));

        // «Pedir datos» desde Facturas emitidas: correo y enfriamiento de 3 días.
        const ask = await http()
          .post(`/admin/platform-invoices/request-fiscal-data/${owner.tenantId}`)
          .set(auth())
          .expect(200);
        expect(ask.body.recipients).toBeGreaterThanOrEqual(1);
        expect(ask.body.missing).toEqual(expect.arrayContaining(['NIF']));
        const mail = await db.platformEmailLog.findFirst({
          where: { recipient: owner.email.toLowerCase(), kind: 'saas_invoice' },
        });
        expect(mail?.bodyText).toContain('/settings/saas-billing');
        const again = await http()
          .post(`/admin/platform-invoices/request-fiscal-data/${owner.tenantId}`)
          .set(auth());
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('fiscal_data_recently_requested');

        // Los completa y ya puede firmar.
        await http()
          .post('/settings/saas-billing/billing-details')
          .set(tenantAuth)
          .send({
            legalName: 'Trasteros Fiscal SL',
            taxId: 'B12345674',
            address: 'Calle Mayor 1',
            city: 'Valencia',
            postalCode: '46001',
            country: 'ES',
          })
          .expect((r) => expect([200, 201]).toContain(r.status));
        const signed = await http()
          .post('/settings/saas-billing/sepa-mandate')
          .set(tenantAuth)
          .send(platformMandateBody('ES9121000418450200051332', 'BBVAESMMXXX'));
        expect(signed.status).toBe(200);
        const nothing = await http()
          .post(`/admin/platform-invoices/request-fiscal-data/${owner.tenantId}`)
          .set(auth());
        expect(nothing.body.code).toBe('nothing_missing');
      } finally {
        process.env.E2E_SKIP_READINESS = prev;
        await db.platformSepaSettings.deleteMany({});
      }
    });
  });
});
