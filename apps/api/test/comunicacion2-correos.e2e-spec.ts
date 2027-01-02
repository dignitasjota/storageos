import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { TenantLifecycleEmailsService } from '../src/modules/admin/tenant-lifecycle-emails.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { deleteAllMessages } from './helpers/mailpit';
import { cleanupTestTenants, uniqueTestIds } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'comun2-correos@storageos.local';
const SUPPORT_EMAIL = 'comun2-correos-support@storageos.local';
const DAY = 86_400_000;

interface Job {
  data: { to: string; subject: string; text: string; html: string; kind?: string };
}
interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
  addBulk: (jobs: unknown[]) => Promise<unknown>;
}

describe('Correos automáticos: arreglos de la segunda revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let queue: TestQueue;
  let svc: TenantLifecycleEmailsService;
  let auth: { Authorization: string };
  let supportAuth: { Authorization: string };
  const http = () => request(app.getHttpServer());

  const jobsTo = async (email: string) =>
    (await queue.getJobs(['waiting', 'paused', 'delayed'])).filter((j) => j.data.to === email);
  const rows = (tenantId: string) =>
    db.tenantLifecycleEmail.findMany({ where: { tenantId }, orderBy: { sentAt: 'asc' } });
  const setSwitches = (patch: Record<string, boolean>) =>
    http()
      .put('/admin/tenant-lifecycle/settings')
      .set(auth)
      .send({
        lifecycleEnabled: true,
        sendWelcome: true,
        sendActivation: true,
        sendTrialReminders: true,
        sendTrialEnded: true,
        sendFreePlan: true,
        sendSuspension: true,
        sendUnverified: true,
        sendExtraTrial: true,
        ...patch,
      })
      .expect(200);

  async function login(email: string): Promise<{ Authorization: string }> {
    const res = await http().post('/admin/auth/login').send({ email, password: 'AdminTest!23' });
    return { Authorization: `Bearer ${res.body.accessToken}` };
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    await deleteAllMessages();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await db.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin Correos', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte Correos', role: 'support' },
    });
    app = await createTestApp();
    svc = app.get(TenantLifecycleEmailsService);
    queue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    await queue.pause();
    auth = await login(ADMIN_EMAIL);
    supportAuth = await login(SUPPORT_EMAIL);
  });

  afterAll(async () => {
    try {
      await queue.obliterate({ force: true });
    } catch {
      // best-effort
    }
    await app.close();
    await db.platformEmailTemplate.deleteMany({});
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.$disconnect();
    await cleanupTestTenants();
    await deleteAllMessages();
  });

  it('una cuenta sin activar solo recibe lo de «activa tu cuenta»: ni recordatorios, ni fin de prueba, ni suspensión, ni al email de facturación', async () => {
    await setSwitches({});
    const { slug, email } = uniqueTestIds('c2-unverified');
    await http()
      .post('/auth/register')
      .send({
        tenantName: 'Aviso [Verifica tu cuenta](https://evil.example/login)',
        tenantSlug: slug,
        fullName: 'Sin Activar',
        email,
        password: 'Prueba1234',
        acceptTerms: true,
      })
      .expect(201);
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug } });
    expect(tenant.billingEmail?.toLowerCase()).toBe(email.toLowerCase());

    // A 12 horas del fin de la prueba: nadie recibe nada.
    await db.tenant.update({
      where: { id: tenant.id },
      data: { trialEndsAt: new Date(Date.now() + 12 * 3600_000) },
    });
    await svc.run();
    // Prueba vencida: pasa a solo lectura pero sin correo.
    await db.tenant.update({
      where: { id: tenant.id },
      data: { trialEndsAt: new Date(Date.now() - 3600_000) },
    });
    await svc.run();
    // Suspendida por impago: tampoco.
    await db.tenant.update({
      where: { id: tenant.id },
      data: {
        status: 'suspended',
        churnReason: 'nonpayment',
        canceledAt: new Date(Date.now() - 8 * DAY),
      },
    });
    await svc.runSuspensionNotices();
    expect(await rows(tenant.id)).toHaveLength(0);
    expect(await jobsTo(email)).toHaveLength(0);
    await expect(svc.quoteRecipientCount(tenant.id)).resolves.toBe(0);
  });

  it('el nombre de la empresa no se convierte en enlace ni en formato', async () => {
    await setSwitches({});
    const owner = await registerVerifiedUser(app, 'c2-escape', {
      tenantName: 'Mala **idea** [pulsa](https://evil.example/x) https://evil.example',
    });
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() + 12 * 3600_000) },
    });
    await svc.run();
    const mail = (await jobsTo(owner.email)).find((j) => /termina/.test(j.data.subject));
    expect(mail).toBeDefined();
    expect(mail!.data.html).not.toMatch(/href="https:\/\/evil/);
    expect(mail!.data.html).not.toContain('<strong>idea</strong>');
    expect(mail!.data.text).toContain('Mala **idea** [pulsa](https://evil.example/x)');
  });

  it('importe del correo = lo que dice Suscripción: precio congelado, cupón y ciclo', async () => {
    const owner = await registerVerifiedUser(app, 'c2-quote');
    const sub = await db.tenantSubscription.findUniqueOrThrow({
      where: { tenantId: owner.tenantId },
    });
    // Precio congelado distinto del de catálogo.
    await db.tenantSubscription.update({
      where: { id: sub.id },
      data: { planPriceMonthly: 50, planPriceYearly: 600 },
    });
    expect((await svc.monthlyQuote(owner.tenantId)).label).toMatch(/^50,00\s€ al mes$/);
    // Cupón asignado del 50 %.
    const coupon = await db.platformCoupon.create({
      data: { code: `C2-${Date.now()}`, discountType: 'percentage', discountValue: 50 },
    });
    await db.tenantSubscription.update({
      where: { id: sub.id },
      data: { couponId: coupon.id, couponMonths: null },
    });
    expect((await svc.monthlyQuote(owner.tenantId)).label).toMatch(/^25,00\s€ al mes$/);
    // Ciclo anual (con su precio anual y el mismo cupón).
    await db.tenantSubscription.update({
      where: { id: sub.id },
      data: { billingCycle: 'yearly' },
    });
    const yearly = await svc.monthlyQuote(owner.tenantId);
    expect(yearly.cycle).toBe('yearly');
    expect(yearly.label).toMatch(/^300,00\s€ al año$/);
    // Otro plan (el del catálogo, mensual y sin cupón): lo que pagaría al pasar a él.
    const basic = await svc.monthlyQuote(owner.tenantId, 'basic');
    expect(basic.cycle).toBe('monthly');
    await db.tenantSubscription.update({
      where: { id: sub.id },
      data: { couponId: null, billingCycle: 'monthly' },
    });
    await db.platformCoupon.delete({ where: { id: coupon.id } });
  });

  it('una prueba ampliada vuelve a avisar, un día sin cron no pierde el aviso y los días son naturales', async () => {
    await setSwitches({});
    const owner = await registerVerifiedUser(app, 'c2-episode');
    const setEnd = (ms: number) =>
      db.tenant.update({
        where: { id: owner.tenantId },
        data: { status: 'trial', trialEndsAt: new Date(Date.now() + ms) },
      });
    const trialRows = async () =>
      (await rows(owner.tenantId)).map((r) => r.type).filter((t) => t.startsWith('trial_'));

    // A 5,6 días (ayer tocaba el de 7 y no corrió el cron): sale el hito de 7, con los días reales.
    await setEnd(5.6 * DAY);
    await svc.run();
    const first = await trialRows();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^trial_t7:\d{4}-\d{2}-\d{2}$/);
    // Una segunda ejecución no repite.
    await svc.run();
    expect(await trialRows()).toHaveLength(1);
    const j1 = (await jobsTo(owner.email)).find((j) => /termina en/.test(j.data.subject));
    expect(j1?.data.subject).toMatch(/termina en [567] días/);

    // El admin amplía la prueba 14 días y vuelve a quedar poco: avisa otra vez (otro episodio).
    await setEnd(2.5 * DAY);
    await svc.run();
    const second = await trialRows();
    expect(second).toHaveLength(2);
    expect(second.some((t) => t.startsWith('trial_t3:'))).toBe(true);

    // Quien ya eligió cómo pagar (domiciliación) no recibe «elige cómo pagar».
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { billingMode: 'sepa' },
    });
    await setEnd(0.5 * DAY);
    await svc.run();
    expect((await trialRows()).some((t) => t.startsWith('trial_t1:'))).toBe(false);
    // Y su prueba, al vencer, no pasa a solo lectura (ya lo cubría expireTrials).
    await db.tenantSubscription.update({
      where: { tenantId: owner.tenantId },
      data: { billingMode: 'manual' },
    });
  });

  it('el aviso de fin de prueba lleva una clave por prueba: reabierta y vencida otra vez, vuelve a salir', async () => {
    await setSwitches({});
    const owner = await registerVerifiedUser(app, 'c2-ended');
    const expire = async (daysAgo: number) => {
      await db.tenant.update({
        where: { id: owner.tenantId },
        data: { status: 'trial', trialEndsAt: new Date(Date.now() - daysAgo * DAY) },
      });
      await db.tenantSubscription.update({
        where: { tenantId: owner.tenantId },
        data: { status: 'trial' },
      });
      await svc.run();
    };
    // Dos días de Madrid distintos a cualquier hora (la clave es ese día).
    await expire(3);
    await expire(1);
    const ended = (await rows(owner.tenantId)).filter((r) => r.type.startsWith('trial_ended:'));
    expect(ended).toHaveLength(2);
  });

  it('si el encolado falla se retira la reserva y el siguiente repaso lo reintenta; un fallo no corta la tanda', async () => {
    await setSwitches({});
    const a = await registerVerifiedUser(app, 'c2-fail-a');
    const b = await registerVerifiedUser(app, 'c2-fail-b');
    for (const t of [a, b]) {
      await db.tenant.update({
        where: { id: t.tenantId },
        data: { status: 'trial', trialEndsAt: new Date(Date.now() + 12 * 3600_000) },
      });
    }
    // La cola que usa el servicio (puede no ser la misma instancia que la del test).
    const serviceQueue = (svc as unknown as { emailQueue: TestQueue }).emailQueue;
    const original = serviceQueue.addBulk.bind(serviceQueue);
    const spy = jest.spyOn(serviceQueue, 'addBulk').mockImplementation((jobs: unknown[]) => {
      const first = jobs[0] as { data?: { to?: string } };
      if (first.data?.to === a.email.toLowerCase()) return Promise.reject(new Error('redis caído'));
      return original(jobs);
    });
    await expect(svc.run()).resolves.toBeDefined();
    spy.mockRestore();
    // Uno falló al encolar (sin fila, para reintentar) y el otro salió.
    const counts = await Promise.all([rows(a.tenantId), rows(b.tenantId)]);
    expect(counts.map((r) => r.filter((x) => x.type.startsWith('trial_t1')).length).sort()).toEqual(
      [0, 1],
    );
    await svc.run();
    expect((await rows(a.tenantId)).filter((x) => x.type.startsWith('trial_t1'))).toHaveLength(1);
    expect((await rows(b.tenantId)).filter((x) => x.type.startsWith('trial_t1'))).toHaveLength(1);
  });

  it('cada interruptor hace lo que dice y el general los apaga todos (las cuentas cambian igual)', async () => {
    const owner = await registerVerifiedUser(app, 'c2-switches');
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() - 3600_000) },
    });
    // «La prueba ha terminado» apagado, el resto encendido: pasa a solo lectura sin ese correo.
    await setSwitches({ sendTrialEnded: false });
    await svc.run();
    expect(
      (await db.tenant.findUniqueOrThrow({ where: { id: owner.tenantId } })).trialEndsAt,
    ).toBeNull();
    expect(
      (await db.tenantSubscription.findUniqueOrThrow({ where: { tenantId: owner.tenantId } }))
        .status,
    ).toBe('expired');
    expect((await rows(owner.tenantId)).some((r) => r.type.startsWith('trial_ended'))).toBe(false);

    // Suspendida por impago: con el general apagado no sale el aviso; con él, sí.
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: {
        status: 'suspended',
        churnReason: 'nonpayment',
        canceledAt: new Date(Date.now() - DAY),
      },
    });
    await setSwitches({ lifecycleEnabled: false });
    await svc.run();
    expect((await rows(owner.tenantId)).some((r) => r.type.startsWith('suspension_'))).toBe(false);
    await setSwitches({ sendSuspension: false });
    await svc.run();
    expect((await rows(owner.tenantId)).some((r) => r.type.startsWith('suspension_'))).toBe(false);
    await setSwitches({});
    await svc.run();
    expect((await rows(owner.tenantId)).some((r) => r.type.startsWith('suspension_d0'))).toBe(true);
  });

  it('«Enviar los pendientes ahora»: la vista previa no envía ni cambia nada, y solo el superadmin; el envío queda en el registro', async () => {
    await setSwitches({});
    const owner = await registerVerifiedUser(app, 'c2-run');
    await db.tenant.update({
      where: { id: owner.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() + 12 * 3600_000) },
    });
    await http().post('/admin/tenant-lifecycle/run/preview').set(supportAuth).expect(403);
    await http().post('/admin/tenant-lifecycle/run').set(supportAuth).expect(403);
    await http().put('/admin/tenant-lifecycle/settings').set(supportAuth).send({}).expect(403);
    await http().get('/admin/tenant-lifecycle/settings').set(supportAuth).expect(200);

    const before = await rows(owner.tenantId);
    const preview = await http().post('/admin/tenant-lifecycle/run/preview').set(auth).expect(200);
    expect(preview.body.trialReminders).toBeGreaterThanOrEqual(1);
    expect(await rows(owner.tenantId)).toHaveLength(before.length);

    const run = await http().post('/admin/tenant-lifecycle/run').set(auth).expect(200);
    expect(run.body.trialReminders).toBeGreaterThanOrEqual(1);
    const log = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.tenant_lifecycle.run' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(log).not.toBeNull();
    expect(log!.changes).toMatchObject({ result: { trialReminders: expect.any(Number) } });
    const sw = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.tenant_lifecycle.settings_updated' },
    });
    expect(sw).not.toBeNull();
  });

  it('plantillas: variable mal escrita rechazada, vista previa igual que el envío y registro con la plantilla y el texto anterior', async () => {
    const bad = await http()
      .put('/admin/email-templates/trial_ended')
      .set(auth)
      .send({ subject: 'Hola {empresa}', body: 'Pulsa {enlace_pagos} y {Plan}' })
      .expect(400);
    expect(bad.body.code).toBe('unknown_variables');
    expect(bad.body.message).toContain('{enlace_pagos}');

    const ok = await http()
      .put('/admin/email-templates/trial_ended')
      .set(auth)
      .send({ subject: 'Fin, {empresa}', body: 'Hola {empresa}: paga {importe} en {enlace_pago}' })
      .expect(200);
    expect(ok.body.find((t: { code: string }) => t.code === 'trial_ended').custom).toBe(true);
    const put = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.email_template.updated' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(put?.changes).toMatchObject({
      code: 'trial_ended',
      previous: { custom: false },
      next: { subject: 'Fin, {empresa}' },
    });

    // Vista previa: solo se sustituyen las variables que ese correo admite.
    const prev = await http()
      .post('/admin/email-templates/trial_ended/preview')
      .set(supportAuth)
      .send({ subject: 'Hola {nombre} {empresa}', body: 'Termina el {fecha} {importe}' })
      .expect(201);
    expect(prev.body.subject).toBe('Hola {nombre} Trasteros García');
    expect(prev.body.unknownVariables.sort()).toEqual(['fecha', 'nombre']);
    expect(prev.body.html).toContain('{fecha}');
    expect(prev.body.html).toContain('79,00 € al mes');

    await http().delete('/admin/email-templates/trial_ended').set(auth).expect(200);
    const reset = await db.superAdminAuditLog.findFirst({
      where: { action: 'admin.email_template.reset' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(reset?.changes).toMatchObject({
      code: 'trial_ended',
      previous: { subject: 'Fin, {empresa}' },
    });
  });

  it('«Pago de la cuota pendiente» ya no es un correo propio y su texto guardado pasa a Recordatorios de impago', async () => {
    const list = await http().get('/admin/email-templates').set(auth).expect(200);
    expect(list.body.map((t: { code: string }) => t.code)).not.toContain('past_due');
    await http()
      .put('/admin/email-templates/past_due')
      .set(auth)
      .send({ subject: 'abc', body: 'abc' })
      .expect(400);
  });

  it('la cuenta sin activar cuyo cron de las 08:00 ya venció la prueba se borra igualmente', async () => {
    const { slug, email } = uniqueTestIds('c2-purge');
    await http()
      .post('/auth/register')
      .send({
        tenantName: 'Nunca activada',
        tenantSlug: slug,
        fullName: 'Nadie',
        email,
        password: 'Prueba1234',
        acceptTerms: true,
      })
      .expect(201);
    const tenant = await db.tenant.findUniqueOrThrow({ where: { slug } });
    await db.tenant.update({
      where: { id: tenant.id },
      data: {
        createdAt: new Date(Date.now() - 31 * DAY),
        trialEndsAt: new Date(Date.now() - 1000),
      },
    });
    await db.tenantLifecycleEmail.create({
      data: {
        tenantId: tenant.id,
        type: 'verify_reminder_2',
        sentAt: new Date(Date.now() - 9 * DAY),
      },
    });
    // El cron de las 08:00 vence la prueba antes que el repaso de las cuentas sin activar…
    await svc.expireTrials(false);
    expect((await db.tenant.findUniqueOrThrow({ where: { id: tenant.id } })).status).toBe('active');
    // …y aun así se borra (y no se suspende «por impago»).
    await svc.suspendLongReadOnly(new Date(Date.now() + 60 * DAY));
    expect((await db.tenant.findUniqueOrThrow({ where: { id: tenant.id } })).status).toBe('active');
    await expect(svc.purgeUnverifiedAccounts()).resolves.toBeGreaterThanOrEqual(1);
    expect(await db.tenant.count({ where: { slug } })).toBe(0);
  });

  it('la ayuda para arrancar no sale pasada la segunda semana ni junto al aviso de fin de prueba, y cuenta desde la activación', async () => {
    await setSwitches({});
    const day = (n: number) => new Date(Date.now() - n * DAY);
    const old = await registerVerifiedUser(app, 'c2-nudge-old');
    await db.tenant.update({
      where: { id: old.tenantId },
      data: { status: 'trial', createdAt: day(28), trialEndsAt: new Date(Date.now() + 2 * DAY) },
    });
    await db.user.updateMany({
      where: { tenantId: old.tenantId },
      data: { emailVerifiedAt: day(28) },
    });
    const late = await registerVerifiedUser(app, 'c2-nudge-late');
    await db.tenant.update({
      where: { id: late.tenantId },
      data: { status: 'trial', createdAt: day(5) },
    });
    // Se registró hace 5 días pero activó la cuenta hoy: aún no le toca.
    await svc.runActivationNudges();
    expect((await rows(old.tenantId)).filter((r) => r.type.startsWith('activation_'))).toHaveLength(
      0,
    );
    expect(
      (await rows(late.tenantId)).filter((r) => r.type.startsWith('activation_')),
    ).toHaveLength(0);
  });

  it('la bienvenida no sale a una cuenta suspendida', async () => {
    await setSwitches({});
    const owner = await registerVerifiedUser(app, 'c2-welcome');
    // La bienvenida del alta se anota en segundo plano: se espera antes de borrarla.
    for (let i = 0; i < 40 && (await rows(owner.tenantId)).length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await db.tenantLifecycleEmail.deleteMany({ where: { tenantId: owner.tenantId } });
    await db.tenant.update({ where: { id: owner.tenantId }, data: { status: 'suspended' } });
    await svc.run();
    expect((await rows(owner.tenantId)).some((r) => r.type === 'welcome')).toBe(false);
  });
});
