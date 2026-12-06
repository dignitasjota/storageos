import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { Queue, type Job } from 'bullmq';
import request from 'supertest';

import { PlatformAnnouncementsService } from '../src/modules/admin/platform-announcements.service';
import { EmailSendProcessor } from '../src/modules/email/email-send.processor';
import { EmailService } from '../src/modules/email/email.service';
import { PlatformEmailLogService } from '../src/modules/email/platform-email-log.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'comunicacion-anuncios@storageos.local';

interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
}

/**
 * Arreglos de Anuncios (revisión del 2026-12-05): destinatarios guardados,
 * reenvío solo a los fallidos, envío a medias que se reanuda sin duplicar,
 * cuentas sin activar, demo y exentas, programados que siguen programados y
 * público vacío.
 */
describe('Comunicación: arreglos de Anuncios (e2e)', () => {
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

  async function draft(subject: string, segment: Record<string, unknown>, commercial = false) {
    const res = await http()
      .post('/admin/announcements/drafts')
      .set(auth())
      .send({
        subject: `e2e-${subject}`,
        body: 'Hola {nombre}, novedad para {empresa}.',
        segment,
        commercial,
      })
      .expect(201);
    return res.body.id as string;
  }
  const sendNow = (id: string) =>
    http().post(`/admin/announcements/${id}/send`).set(auth()).send({ scheduledFor: null });
  /** Procesa un trabajo como lo haría el worker (la cola está en pausa). */
  const processJob = (job: Job, attemptsMade = 0) =>
    app.get(EmailSendProcessor).process({
      name: job.name,
      data: job.data,
      attemptsMade,
      opts: { attempts: 3 },
    } as unknown as Job);
  const recipients = (announcementId: string) =>
    db.platformAnnouncementRecipient.findMany({ where: { announcementId } });

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin Anuncios',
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
    await db.platformAnnouncement.deleteMany({ where: { subject: { startsWith: 'e2e-' } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('G1/M6: reenvía solo a quien falló, una vez, y las cifras son por persona', async () => {
    const a = await registerVerifiedUser(app, 'cfanua', { fullName: 'Ana López' });
    const b = await registerVerifiedUser(app, 'cfanub', { fullName: 'Bea Ruiz' });
    const id = await draft('reenvio', { audience: 'all', tenantIds: [a.tenantId, b.tenantId] });
    await sendNow(id).expect(200);

    // Los destinatarios quedan guardados antes de salir de la cola.
    const saved = await recipients(id);
    expect(saved.map((r) => r.status).sort()).toEqual(['pending', 'pending']);
    // Con correos aún en la cola, no se reenvía (antes lo mandaba otra vez a todos).
    const early = await http().post(`/admin/announcements/${id}/resend-missing`).set(auth());
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('announcement_still_sending');

    // Ana llega; a Bea le falla el envío en los tres intentos.
    const jobs = await jobsOf(id);
    expect(jobs).toHaveLength(2);
    const jobA = jobs.find((j) => j.data.to === a.email.toLowerCase())!;
    const jobB = jobs.find((j) => j.data.to === b.email.toLowerCase())!;
    await processJob(jobA);
    const email = app.get(EmailService);
    const spy = jest.spyOn(email, 'sendRendered').mockRejectedValue(new Error('smtp caído'));
    await expect(processJob(jobB, 0)).rejects.toThrow('smtp caído');
    expect((await recipients(id)).find((r) => r.email === b.email.toLowerCase())?.status).toBe(
      'pending',
    );
    await expect(processJob(jobB, 2)).rejects.toThrow('smtp caído');
    spy.mockRestore();

    // Repetir el trabajo de Ana no le envía otra vez.
    const send = jest.spyOn(email, 'sendRendered');
    await processJob(jobA);
    expect(send).not.toHaveBeenCalled();
    send.mockRestore();

    const row = (
      await http().get('/admin/announcements/history?search=e2e-reenvio').set(auth()).expect(200)
    ).body.items[0];
    expect(row).toMatchObject({ status: 'sent', sent: 1, failed: 1, pending: 0, tracked: true });
    expect(row.recipientsCount).toBe(2);

    // Dos «Reenviar» a la vez: solo uno reenvía, y solo a Bea.
    const [r1, r2] = await Promise.all([
      http().post(`/admin/announcements/${id}/resend-missing`).set(auth()),
      http().post(`/admin/announcements/${id}/resend-missing`).set(auth()),
    ]);
    // Uno reenvía a Bea; el otro no encuentra a nadie o ve que ya está en la cola (409).
    const outcomes = [r1, r2].map((r) => (r.status === 409 ? 'busy' : r.body.recipients));
    expect(outcomes.filter((o) => o === 1)).toHaveLength(1);
    expect(outcomes.filter((o) => o === 0 || o === 'busy')).toHaveLength(1);
    const after = await jobsOf(id);
    const resent = after.filter((j) => j.data.to === b.email.toLowerCase());
    expect(resent.length).toBe(2); // el original (ya terminado) y el de la ronda 1
    expect(after.filter((j) => j.data.to === a.email.toLowerCase())).toHaveLength(1);
    // La cifra de correos no crece con el reenvío.
    const again = (await http().get('/admin/announcements/history?search=e2e-reenvio').set(auth()))
      .body.items[0];
    expect(again.recipientsCount).toBe(2);
    expect(again.pending).toBe(1);

    // Un aviso de entrega del proveedor queda en el destinatario.
    const ana = (await recipients(id)).find((r) => r.email === a.email.toLowerCase())!;
    expect(ana.providerMessageId).toBeTruthy();
    if (ana.providerMessageId) {
      await app.get(PlatformEmailLogService).applyDelivery([ana.providerMessageId], {
        outcome: 'delivered',
        reason: null,
        occurredAt: new Date(),
      });
      const delivered = (
        await http().get('/admin/announcements/history?search=e2e-reenvio').set(auth())
      ).body.items[0];
      expect(delivered.delivered).toBe(1);

      // La queja de spam posterior se anota en el destinatario y cuenta aparte
      // (sigue contando como entregado).
      await app.get(PlatformEmailLogService).markComplaint([ana.providerMessageId], new Date());
      const complained = (
        await http().get('/admin/announcements/history?search=e2e-reenvio').set(auth())
      ).body.items[0];
      expect(complained.complained).toBe(1);
      expect(complained.delivered).toBe(1);
      expect((await recipients(id)).find((r) => r.id === ana.id)?.delivery).toBe('complained');
    }
  });

  it('M2: un envío que se corta tras fijar el público se reanuda sin duplicar', async () => {
    const t = await registerVerifiedUser(app, 'cfanuc');
    const id = await draft('corte', { audience: 'all', tenantIds: [t.tenantId] });
    const add = jest
      .spyOn(Queue.prototype, 'addBulk')
      .mockRejectedValueOnce(new Error('redis caído'));
    const res = await sendNow(id);
    add.mockRestore();
    expect(res.status).toBeGreaterThanOrEqual(500);

    const stuck = await db.platformAnnouncement.findUniqueOrThrow({ where: { id } });
    expect(stuck.status).toBe('sending');
    expect(stuck.recipientsResolvedAt).not.toBeNull();
    expect(await jobsOf(id)).toHaveLength(0);

    const svc = app.get(PlatformAnnouncementsService);
    // Aún no han pasado 15 minutos: no se toca.
    expect(await svc.resumeStuck(new Date())).toBe(0);
    expect(await svc.resumeStuck(new Date(Date.now() + 16 * 60_000))).toBe(1);
    expect((await db.platformAnnouncement.findUniqueOrThrow({ where: { id } })).status).toBe(
      'sent',
    );
    expect(await jobsOf(id)).toHaveLength(1);
    expect(await recipients(id)).toHaveLength(1);
    // La copia del panel del tenant, una sola vez y sin «Hola ,».
    const copies = await db.tenantPlatformMessage.findMany({
      where: { tenantId: t.tenantId, kind: 'announcement' },
    });
    expect(copies).toHaveLength(1);
    expect(copies[0]!.body).toBe('Hola, novedad para Test cfanuc.');

    // Uno atascado sin público fijado no envió nada: vuelve a borrador con el motivo.
    const lost = await draft('perdido', { audience: 'all', tenantIds: [t.tenantId] });
    await db.platformAnnouncement.update({
      where: { id: lost },
      data: { status: 'sending', sendingStartedAt: new Date(Date.now() - 3_600_000) },
    });
    await svc.resumeStuck(new Date());
    const back = await db.platformAnnouncement.findUniqueOrThrow({ where: { id: lost } });
    expect(back.status).toBe('draft');
    expect(back.lastError).toContain('no ha salido');
  });

  it('M3 y decisión 2: ni cuentas sin activar, ni demo, ni exentas en lo comercial', async () => {
    const unverified = await registerVerifiedUser(app, 'cfanud');
    await db.user.update({ where: { id: unverified.userId }, data: { emailVerifiedAt: null } });
    const demo = await registerVerifiedUser(app, 'cfanue');
    await db.tenant.update({ where: { id: demo.tenantId }, data: { tags: { set: ['demo'] } } });
    const exempt = await registerVerifiedUser(app, 'cfanuf');
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { billingExempt: true } });

    const preview = (body: Record<string, unknown>) =>
      http().post('/admin/announcements/preview').set(auth()).send(body).expect(200);

    // Sin activar: ni propietario ni email de facturación de respaldo.
    const p1 = await preview({ segment: { audience: 'all', tenantIds: [unverified.tenantId] } });
    expect(p1.body.recipients).toBe(0);
    // La demo nunca, ni elegida a mano.
    const p2 = await preview({ segment: { audience: 'all', tenantIds: [demo.tenantId] } });
    expect(p2.body.tenants).toBe(0);
    // La exenta: avisos de servicio sí; lo comercial solo si se incluye a propósito.
    const tag = `cfexen${Date.now()}`;
    await db.tenant.update({ where: { id: exempt.tenantId }, data: { tags: { set: [tag] } } });
    const service = await preview({ segment: { audience: 'all', tag } });
    expect(service.body.recipients).toBe(1);
    const commercial = await preview({ segment: { audience: 'all', tag }, commercial: true });
    expect(commercial.body.recipients).toBe(0);
    const included = await preview({
      segment: { audience: 'all', tag, includeExempt: true },
      commercial: true,
    });
    expect(included.body.recipients).toBe(1);

    // Menor 2: a nadie no se da por «Enviado».
    const id = await draft('nadie', { audience: 'all', tenantIds: [unverified.tenantId] });
    const res = await sendNow(id).expect(400);
    expect(res.body.code).toBe('announcement_no_recipients');
    expect((await db.platformAnnouncement.findUniqueOrThrow({ where: { id } })).status).toBe(
      'draft',
    );
    // Programado y sin nadie al llegar su hora: vuelve a borrador con el motivo.
    await http()
      .post(`/admin/announcements/${id}/send`)
      .set(auth())
      .send({ scheduledFor: new Date(Date.now() + 3_600_000).toISOString() })
      .expect(200);
    await app.get(PlatformAnnouncementsService).runScheduled(new Date(Date.now() + 7_200_000));
    const after = await db.platformAnnouncement.findUniqueOrThrow({ where: { id } });
    expect(after.status).toBe('draft');
    expect(after.lastError).toBeTruthy();
  });

  it('menor 4: «sin el extra» no incluye a quien ya lo tiene por su plan', async () => {
    const pro = await registerVerifiedUser(app, 'cfanug');
    await setTenantPlan(pro.slug, 'pro');
    const res = await http()
      .post('/admin/announcements/preview')
      .set(auth())
      .send({ segment: { audience: 'all', missingAddons: ['addon-sepa'], plans: ['pro'] } })
      .expect(200);
    const sample: string[] = res.body.sample;
    expect(sample).not.toContain('Test cfanug');
  });

  it('M4/decisión 7: editar un programado sigue programado; «Pasar a borrador» lo para', async () => {
    const t = await registerVerifiedUser(app, 'cfanuh');
    const id = await draft('programado', { audience: 'all', tenantIds: [t.tenantId] });
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await http()
      .post(`/admin/announcements/${id}/send`)
      .set(auth())
      .send({ scheduledFor: at })
      .expect(200);
    const edited = await http()
      .put(`/admin/announcements/${id}`)
      .set(auth())
      .send({
        subject: 'e2e-programado bis',
        body: 'texto a medias',
        segment: { audience: 'all', tenantIds: [t.tenantId] },
      })
      .expect(200);
    expect(edited.body.status).toBe('scheduled');
    expect(edited.body.scheduledByName).toBe('Admin Anuncios');
    const draftAgain = await http()
      .post(`/admin/announcements/${id}/unschedule`)
      .set(auth())
      .expect(200);
    expect(draftAgain.body.status).toBe('draft');
    await http().post(`/admin/announcements/${id}/unschedule`).set(auth()).expect(400);

    // Menor 21: un cuerpo vacío no envía nada por error.
    await http().post(`/admin/announcements/${id}/send`).set(auth()).send({}).expect(400);
    // Menor 14: el asunto va en una línea.
    await http()
      .put(`/admin/announcements/${id}`)
      .set(auth())
      .send({ subject: 'e2e-uno\ndos', body: 'x', segment: { audience: 'all' } })
      .expect(400);
    // Menor 8: queda rastro en el registro de acciones.
    const actions = await db.superAdminAuditLog.findMany({
      where: { targetId: id },
      select: { action: true },
    });
    expect(actions.map((x) => x.action)).toEqual(
      expect.arrayContaining([
        'admin.announcement.created',
        'admin.announcement.scheduled',
        'admin.announcement.updated',
        'admin.announcement.unscheduled',
      ]),
    );
  });

  it('menor 7: un adjunto del correo directo que nunca se subió no se acepta', async () => {
    const t = await registerVerifiedUser(app, 'cfanui');
    const res = await http()
      .post(`/admin/tenants/${t.tenantId}/email`)
      .set(auth())
      .send({
        subject: 'e2e-directo',
        body: 'Hola',
        attachments: [
          {
            key: `${t.tenantId}/platform-messages/nunca/doc.pdf`,
            name: 'doc.pdf',
            mimeType: 'application/pdf',
            size: 10,
          },
        ],
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('file_not_uploaded');
    // La subida a un tenant que no existe tampoco.
    await http()
      .post('/admin/tenants/00000000-0000-4000-8000-000000000000/email/upload-url')
      .set(auth())
      .send({ fileName: 'a.pdf', mimeType: 'application/pdf', size: 10 })
      .expect(404);
  });
});
