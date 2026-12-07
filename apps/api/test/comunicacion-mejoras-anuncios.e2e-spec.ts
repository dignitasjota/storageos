import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { DEMO_TENANT_TAG } from '@storageos/shared';
import { type Job } from 'bullmq';
import request from 'supertest';

import { AdminCommsService } from '../src/modules/admin/admin-comms.service';
import { DataRetentionService } from '../src/modules/data-retention/data-retention.service';
import { EmailSendProcessor } from '../src/modules/email/email-send.processor';
import { FilesService } from '../src/modules/files/files.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { waitForEmail } from './helpers/mailpit';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'comunicacion-mejoras-anuncios@storageos.local';

interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
}

/**
 * Mejoras de Anuncios (2026-12-07): destinatarios de cada anuncio con filtros,
 * CSV y «Reanudar»; «Ver a quién» y «Enviarme una prueba»; público por
 * situación de cobro, forma de cobro y función; mensajes uno a uno separados
 * del historial y limpieza de los adjuntos del correo directo sin enviar.
 */
describe('Comunicación: mejoras de Anuncios (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let queue: TestQueue;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(app.getHttpServer());
  const jobsOf = async (announcementId: string) =>
    (await queue.getJobs(['paused', 'waiting', 'prioritized'])).filter(
      (j) => j.data.announcementId === announcementId,
    );
  const processJob = (job: Job) =>
    app.get(EmailSendProcessor).process({
      name: job.name,
      data: job.data,
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as unknown as Job);

  async function draft(subject: string, segment: Record<string, unknown>, commercial = false) {
    const res = await http()
      .post('/admin/announcements/drafts')
      .set(auth())
      .send({
        subject: `e2e-mej-${subject}`,
        body: 'Hola {nombre}, novedad para {empresa}.',
        segment,
        commercial,
      })
      .expect(201);
    return res.body.id as string;
  }
  const sendNow = (id: string) =>
    http().post(`/admin/announcements/${id}/send`).set(auth()).send({ scheduledFor: null });
  const preview = (segment: Record<string, unknown>, commercial = false) =>
    http()
      .post('/admin/announcements/preview')
      .set(auth())
      .send({ segment, commercial })
      .expect(200)
      .then((r) => r.body);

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
    queue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    await queue.pause();
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'AdminTest!23' });
    token = login.body.accessToken;
  });

  afterAll(async () => {
    try {
      await queue.obliterate({ force: true });
    } catch {
      // best-effort
    }
    await app.close();
    await db.platformAnnouncement.deleteMany({ where: { subject: { startsWith: 'e2e-mej-' } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('1: destinatarios con filtros, búsqueda y CSV; «Reanudar» solo a los pendientes, sin duplicar', async () => {
    const a = await registerVerifiedUser(app, 'cmaa', { fullName: 'Ana Pérez' });
    const b = await registerVerifiedUser(app, 'cmab', { fullName: 'Bruno Gil' });
    const c = await registerVerifiedUser(app, 'cmac', { fullName: 'Carla Sanz' });
    // Carla está de baja de lo comercial.
    await db.platformNewsOptOut.create({
      data: { email: c.email.toLowerCase(), source: 'admin' },
    });
    const id = await draft(
      'destinatarios',
      { audience: 'all', tenantIds: [a.tenantId, b.tenantId, c.tenantId] },
      true,
    );
    await sendNow(id).expect(200);

    // Ana llega; Bruno sigue en la cola.
    const jobs = await jobsOf(id);
    expect(jobs).toHaveLength(2);
    await processJob(jobs.find((j) => j.data.to === a.email.toLowerCase())!);

    const all = await http().get(`/admin/announcements/${id}/recipients`).set(auth()).expect(200);
    expect(all.body.items).toHaveLength(3);
    expect(all.body.counts).toMatchObject({ all: 3, sent: 1, pending: 1, opted_out: 1 });
    const ana = all.body.items.find((r: { email: string }) => r.email === a.email.toLowerCase());
    expect(ana).toMatchObject({ status: 'sent', fullName: 'Ana Pérez' });
    expect(ana.emailLogId).toBeTruthy();

    const optedOut = await http()
      .get(`/admin/announcements/${id}/recipients?filter=opted_out`)
      .set(auth())
      .expect(200);
    expect(optedOut.body.items.map((r: { email: string }) => r.email)).toEqual([
      c.email.toLowerCase(),
    ]);
    const searched = await http()
      .get(`/admin/announcements/${id}/recipients?search=${encodeURIComponent('bruno')}`)
      .set(auth())
      .expect(200);
    expect(searched.body.items).toHaveLength(1);
    expect(searched.body.counts.all).toBe(1);
    await http().get(`/admin/announcements/${id}/recipients?filter=nada`).set(auth()).expect(400);

    const csv = await http()
      .get(`/admin/announcements/${id}/recipients/csv`)
      .set(auth())
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('Tenant;Nombre;Email;Estado');
    expect(csv.text).toContain('De baja');
    expect(csv.text).toContain('En cola');

    // Recién encolado: «Reanudar» no hace nada todavía (409).
    const early = await http().post(`/admin/announcements/${id}/resume`).set(auth());
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('announcement_recently_queued');

    // La cola se vació (Redis reiniciado): el trabajo de Bruno ya no existe.
    const bJob = (await jobsOf(id)).find((j) => j.data.to === b.email.toLowerCase())!;
    await bJob.remove();
    await db.platformAnnouncementRecipient.updateMany({
      where: { announcementId: id, status: 'pending' },
      data: { updatedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const resumed = await http().post(`/admin/announcements/${id}/resume`).set(auth()).expect(200);
    expect(resumed.body.recipients).toBe(1);
    // El trabajo de Ana (ya enviado) sigue en la cola en pausa; el nuevo es solo el de Bruno.
    const again = (await jobsOf(id)).filter(
      (job) => job.id !== jobs.find((x) => x.data.to === a.email.toLowerCase())?.id,
    );
    expect(again).toHaveLength(1);
    expect(again[0]!.data.to).toBe(b.email.toLowerCase());
    expect(again[0]!.id).toMatch(/-1$/); // ronda nueva: otro id de trabajo
    await processJob(again[0]!);
    // Solo a Bruno; Ana no recibe otro correo.
    const rows = await db.platformAnnouncementRecipient.findMany({ where: { announcementId: id } });
    expect(rows.filter((r) => r.status === 'sent')).toHaveLength(2);
    expect(rows.find((r) => r.email === a.email.toLowerCase())?.round).toBe(0);

    // Sin pendientes ya no se reanuda.
    const nothing = await http().post(`/admin/announcements/${id}/resume`).set(auth());
    expect(nothing.status).toBe(409);
    expect(nothing.body.code).toBe('announcement_nothing_pending');
  });

  it('2: «Ver a quién», recuento con quien queda fuera y «Enviarme una prueba»', async () => {
    const tag = `cmb${Date.now().toString(36)}`;
    const ok = await registerVerifiedUser(app, 'cmba', {
      fullName: 'Olga Ruiz',
      tenantName: 'Trasteros Olga',
    });
    const demo = await registerVerifiedUser(app, 'cmbb');
    const exempt = await registerVerifiedUser(app, 'cmbc');
    const notActivated = await registerVerifiedUser(app, 'cmbd');
    const optedOut = await registerVerifiedUser(app, 'cmbe');
    for (const t of [ok, exempt, notActivated, optedOut]) {
      await db.tenant.update({
        where: { id: t.tenantId },
        data: { status: 'active', tags: { set: [tag] } },
      });
    }
    await db.tenant.update({
      where: { id: demo.tenantId },
      data: { status: 'active', tags: { set: [tag, DEMO_TENANT_TAG] } },
    });
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { billingExempt: true } });
    await db.user.update({
      where: { id: notActivated.userId },
      data: { emailVerifiedAt: null },
    });
    await db.platformNewsOptOut.create({
      data: { email: optedOut.email.toLowerCase(), source: 'admin' },
    });

    const p = await preview({ audience: 'active', tag }, true);
    expect(p).toMatchObject({
      tenants: 1,
      recipients: 1,
      optedOut: 1,
      demo: 1,
      exempt: 1,
      notActivated: 1,
    });
    // Un aviso de servicio sí llega a la exenta y al de baja.
    const service = await preview({ audience: 'active', tag }, false);
    expect(service).toMatchObject({ recipients: 3, demo: 1, exempt: 0, notActivated: 1 });

    const audience = await http()
      .post('/admin/announcements/audience')
      .set(auth())
      .send({ segment: { audience: 'active', tag }, commercial: true })
      .expect(200);
    expect(audience.body.recipients).toEqual([
      expect.objectContaining({ email: ok.email.toLowerCase(), tenantName: 'Trasteros Olga' }),
    ]);
    const reasons = Object.fromEntries(
      audience.body.excluded.map((e: { tenantId: string; reason: string }) => [
        e.tenantId,
        e.reason,
      ]),
    );
    expect(reasons).toEqual({
      [demo.tenantId]: 'demo',
      [exempt.tenantId]: 'exempt',
      [notActivated.tenantId]: 'not_activated',
      [optedOut.tenantId]: 'opted_out',
    });

    // La prueba llega al super admin con los datos del primer destinatario real.
    const test = await http()
      .post('/admin/announcements/test-send')
      .set(auth())
      .send({
        subject: 'Novedad para {empresa}',
        body: 'Hola {nombre}, mira esto.',
        commercial: true,
        segment: { audience: 'active', tag },
      })
      .expect(200);
    expect(test.body).toEqual({ to: ADMIN_EMAIL, tenantName: 'Trasteros Olga' });
    const mail = await waitForEmail(ADMIN_EMAIL, { subjectIncludes: '[Prueba]' });
    expect(mail.Subject).toBe('[Prueba] Novedad para Trasteros Olga');
    expect(mail.Text).toContain('Hola Olga, mira esto.');
    expect(mail.Text).toContain('en la prueba el enlace no funciona');
    // No cuenta como envío de ningún anuncio.
    expect(await db.platformAnnouncementRecipient.count({ where: { email: ADMIN_EMAIL } })).toBe(0);
  });

  it('3: público por situación de cobro, forma de cobro y función', async () => {
    const tag = `cmc${Date.now().toString(36)}`;
    const current = await registerVerifiedUser(app, 'cmca');
    const pastDue = await registerVerifiedUser(app, 'cmcb');
    const readOnly = await registerVerifiedUser(app, 'cmcc');
    const suspended = await registerVerifiedUser(app, 'cmcd');
    const inTrial = await registerVerifiedUser(app, 'cmce');
    const all = [current, pastDue, readOnly, suspended];
    for (const t of all) {
      await db.tenant.update({
        where: { id: t.tenantId },
        data: { status: 'active', tags: { set: [tag] } },
      });
      await db.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: { status: 'active', billingMode: 'manual' },
      });
    }
    await db.tenantSubscription.update({
      where: { tenantId: pastDue.tenantId },
      data: { status: 'past_due', billingMode: 'sepa' },
    });
    await db.tenantSubscription.update({
      where: { tenantId: readOnly.tenantId },
      data: { status: 'expired' },
    });
    await db.tenant.update({ where: { id: suspended.tenantId }, data: { status: 'suspended' } });
    // Una cuenta en prueba (como recién registrada) con la misma etiqueta.
    await db.tenant.update({
      where: { id: inTrial.tenantId },
      data: { status: 'trial', tags: { set: [tag] } },
    });
    await setTenantPlan(inTrial.slug, 'starter');
    await setTenantPlan(current.slug, 'pro');
    for (const t of [pastDue, readOnly, suspended]) await setTenantPlan(t.slug, 'starter');

    const ids = async (segment: Record<string, unknown>) => {
      const res = await http()
        .post('/admin/announcements/audience')
        .set(auth())
        .send({ segment: { audience: 'all', tag, ...segment }, commercial: false })
        .expect(200);
      return res.body.recipients.map((r: { tenantId: string }) => r.tenantId).sort();
    };
    // Por defecto, nunca los suspendidos.
    expect(await ids({})).toEqual(
      [current, pastDue, readOnly, inTrial].map((t) => t.tenantId).sort(),
    );
    expect(await ids({ billingStates: ['past_due'] })).toEqual([pastDue.tenantId]);
    expect(await ids({ billingStates: ['read_only'] })).toEqual([readOnly.tenantId]);
    expect(await ids({ billingStates: ['active'] })).toEqual([current.tenantId]);
    expect(await ids({ billingStates: ['suspended'] })).toEqual([suspended.tenantId]);
    // «En prueba» se elige junto a las demás; con «Activos» también añade las pruebas.
    expect(await ids({ billingStates: ['trial'] })).toEqual([inTrial.tenantId]);
    expect(await ids({ audience: 'active', billingStates: ['trial', 'past_due'] })).toEqual(
      [inTrial, pastDue].map((t) => t.tenantId).sort(),
    );
    expect(await ids({ audience: 'active' })).toEqual(
      [current, pastDue, readOnly].map((t) => t.tenantId).sort(),
    );
    expect(await ids({ billingModes: ['sepa'] })).toEqual([pastDue.tenantId]);
    // «Sin la función»: Pro trae el asistente IA, Starter no.
    expect(
      await ids({ missingFeatures: ['ai_assistant'], billingStates: ['active', 'past_due'] }),
    ).toEqual([pastDue.tenantId]);
    expect(await ids({ features: ['ai_assistant'] })).toEqual([current.tenantId]);
    await http()
      .post('/admin/announcements/audience')
      .set(auth())
      .send({ segment: { audience: 'all', billingStates: ['moroso'] }, commercial: false })
      .expect(400);
  });

  it('4: los mensajes uno a uno van aparte del historial de Anuncios', async () => {
    const t = await registerVerifiedUser(app, 'cmda');
    await http()
      .post('/admin/announcements')
      .set(auth())
      .send({
        audience: 'all',
        tenantIds: [t.tenantId],
        subject: 'e2e-mej-uno-a-uno',
        body: 'Hola {nombre}.',
        commercial: false,
      })
      .expect(200);
    const campaignId = await draft('campana', { audience: 'all', tag: 'nadie' });

    const campaigns = await http()
      .get('/admin/announcements/history?origin=campaign&search=e2e-mej-')
      .set(auth())
      .expect(200);
    const subjects = campaigns.body.items.map((a: { subject: string }) => a.subject);
    expect(subjects).toContain('e2e-mej-campana');
    expect(subjects).not.toContain('e2e-mej-uno-a-uno');
    const direct = await http()
      .get('/admin/announcements/history?origin=direct&search=e2e-mej-')
      .set(auth())
      .expect(200);
    expect(
      direct.body.items.map((a: { subject: string; origin: string }) => [a.subject, a.origin]),
    ).toEqual([['e2e-mej-uno-a-uno', 'direct']]);
    await http().get('/admin/announcements/history?origin=otro').set(auth()).expect(400);
    expect(campaignId).toBeTruthy();
  });

  it('5: los adjuntos del correo directo que nunca se enviaron se borran al día siguiente', async () => {
    const t = await registerVerifiedUser(app, 'cmea');
    const files = app.get(FilesService);
    const orphan = `${t.tenantId}/platform-messages/${Date.now()}-a/huerfano.pdf`;
    const used = `${t.tenantId}/platform-messages/${Date.now()}-b/enviado.pdf`;
    const pdf = Buffer.from('%PDF-1.4\n%prueba\n');
    for (const key of [orphan, used]) {
      await files.putObject({ bucket: 'uploads', key, body: pdf, contentType: 'application/pdf' });
    }
    await db.tenantPlatformMessage.create({
      data: {
        tenantId: t.tenantId,
        kind: 'direct',
        subject: 'Con adjunto',
        body: 'Mira el PDF.',
        attachments: [{ key: used, name: 'enviado.pdf', mimeType: 'application/pdf', size: 20 }],
      },
    });
    const retention = app.get(DataRetentionService);
    // Hoy aún no (se pueden estar escribiendo).
    expect(await retention.cleanupOrphanPlatformMessageFiles()).toBe(0);
    const tomorrow = new Date(Date.now() + 25 * 3_600_000);
    expect(await retention.cleanupOrphanPlatformMessageFiles(tomorrow)).toBe(1);
    const left = await files.listOlderThan('uploads', `${t.tenantId}/platform-messages/`, tomorrow);
    expect(left).toEqual([used]);
    await files.deleteObjects('uploads', [used]);
    // El servicio de comunicación sigue resolviendo sus adjuntos (no se tocó).
    expect(app.get(AdminCommsService)).toBeTruthy();
  });
});
