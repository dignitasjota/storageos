import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { TenantLifecycleEmailsService } from '../src/modules/admin/tenant-lifecycle-emails.service';
import { PlatformDunningService } from '../src/modules/billing-saas/platform-dunning.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'admin-cobros-impago@storageos.local';
const DAY = 86_400_000;

/**
 * Arreglos de «Recordatorios de impago» (03-12): pasos escalonados, SEPA con
 * la orden firmada, bajas y suspensiones a mano, solo lectura, rearme,
 * direcciones bloqueadas, «Enviar recordatorio» y la tarea diaria.
 */
describe('Cobros: recordatorios de impago (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let dunning: PlatformDunningService;
  let lifecycle: TenantLifecycleEmailsService;
  const suppressed: string[] = [];

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Impago',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    dunning = app.get(PlatformDunningService);
    lifecycle = app.get(TenantLifecycleEmailsService);
    const login = await request(app.getHttpServer())
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    await db.platformDunningSettings.updateMany({ data: { enabled: false, enabledAt: null } });
    await db.emailSuppression.deleteMany({ where: { email: { in: suppressed } } });
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  const auth = () => ({ Authorization: `Bearer ${token}` });

  function settings(body: Record<string, unknown>) {
    return request(app.getHttpServer())
      .put('/admin/platform-dunning/settings')
      .set(auth())
      .send(body);
  }

  /** Activa el escalado como si llevara activado mucho tiempo (3/10/21). */
  async function enableLongAgo() {
    await settings({ enabled: true, reminder1Days: 3, reminder2Days: 10, suspendDays: 21 }).expect(
      200,
    );
    await db.platformDunningSettings.updateMany({ data: { enabledAt: new Date('2020-01-01') } });
  }

  /** Tenant operando con la cuota vencida hace `days` días (pago a mano). */
  async function debtor(
    prefix: string,
    days: number,
    opts: { status?: 'active' | 'past_due'; billingMode?: string } = {},
  ) {
    const owner = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        status: 'active',
        trialEndsAt: null,
        trialEndedAt: new Date(Date.now() - 400 * DAY),
      },
    });
    const end = new Date(Date.now() - days * DAY);
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: {
        status: opts.status ?? 'past_due',
        billingMode: opts.billingMode ?? 'manual',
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

  const mails = (email: string) =>
    db.platformEmailLog.findMany({
      where: { recipient: email.toLowerCase(), kind: 'payment_pending' },
      orderBy: { createdAt: 'asc' },
    });

  it('ajustes: días estrictamente en orden, errores en palabras y un {} no apaga nada', async () => {
    const same = await settings({ reminder1Days: 3, reminder2Days: 3, suspendDays: 3 });
    expect(same.status).toBe(400);
    expect(same.body.message).toContain('segundo recordatorio');
    const decimals = await settings({ reminder1Days: 2.5 });
    expect(decimals.status).toBe(400);
    expect(decimals.body.message).toContain('número entero');
    await enableLongAgo();
    // Solo cambia la suspensión: el resto (y el «activado») sigue igual.
    const partial = await settings({ suspendDays: 25 });
    expect(partial.status).toBe(200);
    expect(partial.body).toMatchObject({ enabled: true, reminder1Days: 3, suspendDays: 25 });
    const empty = await settings({});
    expect(empty.status).toBe(200);
    expect(empty.body.enabled).toBe(true);
    // Con lo guardado, un segundo recordatorio después de la suspensión no vale.
    expect((await settings({ reminder2Days: 30 })).status).toBe(400);
    await settings({ suspendDays: 21 }).expect(200);
  });

  it('G1: un paso por día aunque los umbrales estén superados; al activarlo cuenta desde ese día', async () => {
    await enableLongAgo();
    const t = await debtor('impagog1', 25);
    const now = new Date();
    await dunning.run(now);
    expect(await steps(t.tenantId)).toEqual(['reminder_1']);
    // La misma mañana otra vez: nada nuevo.
    await dunning.run(new Date(now.getTime() + 60_000));
    expect(await steps(t.tenantId)).toEqual(['reminder_1']);
    // Al día siguiente tampoco (7 días entre el primero y el segundo).
    await dunning.run(new Date(now.getTime() + DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1']);
    await dunning.run(new Date(now.getTime() + 7 * DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1', 'reminder_2']);
    // Y la suspensión, 11 días después del segundo (no antes).
    await dunning.run(new Date(now.getTime() + 17 * DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1', 'reminder_2']);
    await dunning.run(new Date(now.getTime() + 18 * DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1', 'reminder_2', 'suspend']);
    const tenant = await db.tenant.findUniqueOrThrow({ where: { id: t.tenantId } });
    expect(tenant.status).toBe('suspended');
    expect(tenant.churnReason).toBe('nonpayment');
    // Los dos recordatorios son distintos, con la fecha de la suspensión; y la
    // suspensión deja rastro y avisa al super admin.
    const sent = await mails(t.email);
    expect(sent.map((m) => m.subject)).toEqual([
      expect.stringContaining('Pago pendiente'),
      expect.stringContaining('Segundo aviso'),
      expect.stringContaining('suspendida'),
    ]);
    expect(sent[0]!.bodyText).toContain('se suspenderá');
    expect(
      await db.auditLog.count({
        where: { tenantId: t.tenantId, action: 'tenant.dunning_suspended' },
      }),
    ).toBe(1);
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_dunning.suspended', link: { contains: t.tenantId } },
      }),
    ).toBe(1);
    // El aviso del día de la suspensión de los correos de ciclo de vida ya
    // está dado: no le llega otro distinto por lo mismo.
    await lifecycle.runSuspensionNotices(new Date(now.getTime() + 18 * DAY + 60_000));
    expect(
      await db.tenantLifecycleEmail.count({
        where: { tenantId: t.tenantId, type: { startsWith: 'suspension_d0' } },
      }),
    ).toBe(1);

    // Activarlo de nuevo con un impago antiguo no lo reclama hasta los días del primer paso.
    await settings({ enabled: false }).expect(200);
    await settings({ enabled: true }).expect(200);
    const old = await debtor('impagog1b', 40);
    await dunning.run(new Date());
    expect(await steps(old.tenantId)).toEqual([]);
    await dunning.run(new Date(Date.now() + 3 * DAY));
    expect(await steps(old.tenantId)).toEqual(['reminder_1']);
    await enableLongAgo();
  });

  it('G2 y decisión 3: SEPA con la orden firmada esperando remesa no es impago', async () => {
    await enableLongAgo();
    const t = await debtor('impagog2', 25, { status: 'active', billingMode: 'sepa' });
    await db.platformSepaMandate.create({
      data: {
        tenantId: t.tenantId,
        reference: `E2E-${Date.now()}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    expect(await dunning.markLapsedManualPastDue()).toBeGreaterThanOrEqual(0);
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.status).toBe('active');
    // Uno marcado antes vuelve a estar al día.
    await db.tenantSubscription.update({
      where: { tenantId: t.tenantId },
      data: { status: 'past_due' },
    });
    await dunning.markLapsedManualPastDue();
    expect(
      (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } })).status,
    ).toBe('active');
    await dunning.run();
    expect(await steps(t.tenantId)).toEqual([]);
    // «Enviar recordatorio» tampoco: no es impago.
    const r = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('payment_in_progress');
    // El super admin sabe que hay cuotas esperando remesa.
    await db.superAdminNotification.deleteMany({
      where: { type: 'platform_sepa.awaiting_remittance' },
    });
    await dunning.notifyBillingAlerts();
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_sepa.awaiting_remittance' },
      }),
    ).toBe(1);

    // Sin orden firmada sí es impago.
    const noMandate = await debtor('impagog2b', 5, { status: 'active', billingMode: 'sepa' });
    await dunning.markLapsedManualPastDue();
    expect(
      (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: noMandate.tenantId } }))
        .status,
    ).toBe('past_due');
  });

  it('G3: un dado de baja no pasa a pago pendiente, ni avisa ni recibe correos', async () => {
    await enableLongAgo();
    const t = await debtor('impagog3', 10, { status: 'active' });
    await db.tenant.update({
      where: { id: t.tenantId },
      data: { status: 'cancelled', churnReason: 'other', canceledAt: new Date() },
    });
    await dunning.runDaily();
    const sub = await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } });
    expect(sub.status).toBe('active');
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_billing.past_due', link: { contains: t.tenantId } },
      }),
    ).toBe(0);
    expect(await mails(t.email)).toHaveLength(0);
    const r = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('tenant_not_live');
  });

  it('G4: a un suspendido a mano por otro motivo no se le dice que es por un pago', async () => {
    const t = await debtor('impagog4', 6);
    await db.tenant.update({
      where: { id: t.tenantId },
      data: { status: 'suspended', churnReason: 'other', canceledAt: new Date() },
    });
    await lifecycle.runSuspensionNotices();
    expect(
      await db.tenantLifecycleEmail.count({
        where: { tenantId: t.tenantId, type: { startsWith: 'suspension_' } },
      }),
    ).toBe(0);
    const r = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(r.status).toBe(200);
    const [mail] = await mails(t.email);
    expect(mail!.subject).toContain('Recordatorio');
    expect(mail!.bodyText).not.toContain('suspendid');
  });

  it('G5: el solo lectura con la orden firmada no se suspende; sin ella, sí y con aviso', async () => {
    const paying = await registerVerifiedUser(app, 'impagog5');
    const idle = await registerVerifiedUser(app, 'impagog5b');
    for (const t of [paying, idle]) {
      await db.tenant.update({ where: { id: t.tenantId }, data: { status: 'active' } });
      await db.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { status: 'expired', currentPeriodEnd: new Date(Date.now() - 35 * DAY) },
      });
    }
    await db.platformSepaMandate.create({
      data: {
        tenantId: paying.tenantId,
        reference: `E2E-G5-${Date.now()}`,
        ibanEncrypted: 'x',
        ibanLast4: '1332',
        signedAt: new Date(),
        status: 'active',
        signatureStatus: 'signed',
      },
    });
    await db.tenantLifecycleEmail.create({
      data: { tenantId: idle.tenantId, type: 'trial_ended:2027-01-01' },
    });
    await lifecycle.suspendLongReadOnly();
    expect((await db.tenant.findUniqueOrThrow({ where: { id: paying.tenantId } })).status).toBe(
      'active',
    );
    expect((await db.tenant.findUniqueOrThrow({ where: { id: idle.tenantId } })).status).toBe(
      'suspended',
    );
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_dunning.suspended', link: { contains: idle.tenantId } },
      }),
    ).toBe(1);
  });

  it('M1: reactivar a mano sin perdonar la cuota vuelve a empezar el escalado', async () => {
    await enableLongAgo();
    const t = await debtor('impagom1', 30);
    const now = new Date();
    await dunning.run(now);
    await dunning.run(new Date(now.getTime() + 7 * DAY));
    await dunning.run(new Date(now.getTime() + 18 * DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1', 'reminder_2', 'suspend']);
    await request(app.getHttpServer())
      .post(`/admin/tenants/${t.tenantId}/reactivate`)
      .set(auth())
      .send({ reason: 'Le doy una semana' });
    expect((await db.tenant.findUniqueOrThrow({ where: { id: t.tenantId } })).status).toBe(
      'active',
    );
    expect(await steps(t.tenantId)).toEqual([]);
    // Cuenta desde hoy: el primer recordatorio a los 3 días.
    await dunning.run(new Date());
    expect(await steps(t.tenantId)).toEqual([]);
    await dunning.run(new Date(Date.now() + 3 * DAY));
    expect(await steps(t.tenantId)).toEqual(['reminder_1']);
  });

  it('M10: con la dirección bloqueada no se da por avisado y se avisa al super admin', async () => {
    await enableLongAgo();
    const t = await debtor('impagom10', 25);
    suppressed.push(t.email.toLowerCase());
    await db.emailSuppression.create({
      data: { email: t.email.toLowerCase(), tenantId: null, scope: 'all', reason: 'hard_bounce' },
    });
    const res = await dunning.run();
    expect(res.undelivered).toBeGreaterThanOrEqual(1);
    expect(await steps(t.tenantId)).toEqual([]);
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_dunning.undelivered', link: { contains: t.tenantId } },
      }),
    ).toBe(1);
    const r = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('reminder_not_delivered');
  });

  it('«Enviar recordatorio»: acepta la cuota vencida sin marcar, tiene enfriamiento y queda auditado con su tenant', async () => {
    const t = await debtor('impagoremind', 3, { status: 'active' });
    const first = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(first.status).toBe(200);
    expect(first.body.recipients).toBeGreaterThanOrEqual(1);
    const second = await request(app.getHttpServer())
      .post(`/admin/billing/receivables/${t.tenantId}/remind`)
      .set(auth());
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('reminder_recently_sent');
    expect(second.body.message).toContain('24 horas');
    expect(await mails(t.email)).toHaveLength(1);
    // El interceptor escribe en segundo plano.
    await new Promise((r) => setTimeout(r, 300));
    const audit = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.billing.reminder_sent', targetTenantId: t.tenantId },
    });
    expect(audit).not.toBeNull();
  });

  it('pidió la baja o Redsys con reintentos: no se marca impago', async () => {
    const leaving = await debtor('impagobaja', 2, { status: 'active' });
    await db.tenantSubscription.update({
      where: { tenantId: leaving.tenantId },
      data: { cancelRequestedAt: new Date(Date.now() - 3 * DAY) },
    });
    const card = await debtor('impagoredsys', 1, { status: 'active', billingMode: 'redsys' });
    await db.platformRedsysCard.create({
      data: { tenantId: card.tenantId, identifierEncrypted: 'x', last4: '4242' },
    });
    await dunning.markLapsedManualPastDue();
    for (const id of [leaving.tenantId, card.tenantId]) {
      expect(
        (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: id } })).status,
      ).toBe('active');
    }
  });

  it('«Ejecutar ahora» hace lo de la tarea diaria y lo dice', async () => {
    await enableLongAgo();
    const t = await debtor('impagorun', 4, { status: 'active' });
    const res = await request(app.getHttpServer()).post('/admin/platform-dunning/run').set(auth());
    expect(res.status).toBe(201);
    expect(res.body.enabled).toBe(true);
    expect(res.body.markedPastDue).toBeGreaterThanOrEqual(1);
    expect(typeof res.body.addonsSuspended).toBe('number');
    expect(
      (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: t.tenantId } })).status,
    ).toBe('past_due');
    expect(await steps(t.tenantId)).toEqual(['reminder_1']);
    // El aviso al super admin, una vez por periodo aunque se ejecute más veces.
    await dunning.notifyBillingAlerts();
    await dunning.notifyBillingAlerts();
    expect(
      await db.superAdminNotification.count({
        where: { type: 'platform_billing.past_due', link: { contains: t.tenantId } },
      }),
    ).toBe(1);
  });

  it('el negocio propio de la plataforma nunca pasa a impago', async () => {
    const own = await debtor('impagoown', 10, { status: 'active' });
    const billing = await db.platformBillingSettings.findFirst();
    const prev = billing?.ownTenantId ?? null;
    if (billing) {
      await db.platformBillingSettings.update({
        where: { id: billing.id },
        data: { ownTenantId: own.tenantId },
      });
    } else {
      await db.platformBillingSettings.create({ data: { ownTenantId: own.tenantId } });
    }
    try {
      await dunning.markLapsedManualPastDue();
      expect(
        (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: own.tenantId } }))
          .status,
      ).toBe('active');
    } finally {
      await db.platformBillingSettings.updateMany({ data: { ownTenantId: prev } });
    }
  });
});
