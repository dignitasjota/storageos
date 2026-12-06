import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import { isSuperAdminPushType } from '@storageos/shared';
import request from 'supertest';

import { EmailSuppressionsService } from '../src/modules/email/email-suppressions.service';
import { EmailService } from '../src/modules/email/email.service';
import { ProductUpdatesDigestService } from '../src/modules/product-updates/product-updates-digest.service';

import { registerVerifiedUser, type VerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'comunicacion-bajas@storageos.local';
const SUPPORT_EMAIL = 'comunicacion-bajas-soporte@storageos.local';
const BREVO_TOKEN = process.env.EMAIL_WEBHOOK_TOKEN!;

interface TestJob {
  data: Record<string, unknown>;
}
interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<TestJob[]>;
}

/**
 * Baja única de las «novedades y ofertas» de TrasterOS, por dirección
 * (decisión 1 de la revisión de Comunicación del 2026-12-05).
 */
describe('Comunicación: baja única de novedades y ofertas (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let supportToken: string;
  let emailQueue: TestQueue;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => request(app.getHttpServer());
  const lower = (u: VerifiedUser) => u.email.toLowerCase();

  async function jobsTo(email: string): Promise<TestJob[]> {
    const jobs = await emailQueue.getJobs(['paused', 'waiting', 'prioritized']);
    return jobs.filter((j) => j.data.to === email.toLowerCase());
  }

  async function commercial(tenantIds: string[], subject: string) {
    return http()
      .post('/admin/announcements')
      .set(auth())
      .send({ audience: 'all', tenantIds, subject, body: 'Oferta para ti', commercial: true });
  }

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    const passwordHash = await argonHash('AdminTest!23');
    await db.superAdmin.create({
      data: { email: ADMIN_EMAIL, passwordHash, fullName: 'Admin Bajas', role: 'superadmin' },
    });
    await db.superAdmin.create({
      data: { email: SUPPORT_EMAIL, passwordHash, fullName: 'Soporte Bajas', role: 'support' },
    });
    app = await createTestApp();
    emailQueue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    await emailQueue.pause();
    token = (
      await http().post('/admin/auth/login').send({ email: ADMIN_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken;
    supportToken = (
      await http()
        .post('/admin/auth/login')
        .send({ email: SUPPORT_EMAIL, password: 'AdminTest!23' })
    ).body.accessToken;
  });

  afterAll(async () => {
    try {
      await emailQueue.obliterate({ force: true });
    } catch {
      // best-effort
    }
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: { in: [ADMIN_EMAIL, SUPPORT_EMAIL] } } });
    await db.platformNewsOptOut.deleteMany({ where: { email: { endsWith: '@e2e.local' } } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('la queja de spam de un correo de la plataforma da de baja, marca el correo, avisa y no toca las campañas de los tenants', async () => {
    const owner = await registerVerifiedUser(app, 'bajspam');
    const messageId = `<spam-${Date.now()}@brevo.e2e>`;
    const row = await db.platformEmailLog.create({
      data: {
        tenantId: owner.tenantId,
        recipient: lower(owner),
        subject: 'Oferta de diciembre',
        bodyText: 'Oferta',
        bodyHtml: '<p>Oferta</p>',
        kind: 'admin_message',
        category: 'admin_messages',
        status: 'delivered',
        provider: 'brevo',
        providerMessageId: messageId,
      },
    });

    const res = await http()
      .post(`/webhooks/email-events/brevo?token=${BREVO_TOKEN}`)
      .send({ event: 'spam', 'message-id': messageId, email: owner.email });
    expect(res.status).toBe(200);
    expect(res.body.matched).toBe(1);

    const optOut = await db.platformNewsOptOut.findUniqueOrThrow({
      where: { email: lower(owner) },
    });
    expect(optOut.source).toBe('spam_complaint');
    expect(optOut.emailLogId).toBe(row.id);
    const marked = await db.platformEmailLog.findUniqueOrThrow({ where: { id: row.id } });
    expect(marked.complainedAt).not.toBeNull();
    expect(marked.status).toBe('delivered');

    // Ya no hay supresión global «solo comerciales»: las campañas de los
    // tenants de los que sea inquilino no se cortan.
    expect(
      await db.emailSuppression.count({ where: { email: lower(owner), tenantId: null } }),
    ).toBe(0);
    const suppressions = app.get(EmailSuppressionsService);
    expect(await suppressions.blockedForMarketing(owner.tenantId, owner.email)).toBe(false);

    // Aviso al super admin, una vez (la queja repetida no avisa otra vez).
    await http()
      .post(`/webhooks/email-events/brevo?token=${BREVO_TOKEN}`)
      .send({ event: 'spam', 'message-id': messageId, email: owner.email })
      .expect(200);
    const notices = await db.superAdminNotification.findMany({
      where: { type: 'email.spam_complaint', title: { startsWith: `${lower(owner)} ` } },
    });
    expect(notices).toHaveLength(1);
    // También llega por push al super admin (decisión 12).
    expect(isSuperAdminPushType('email.spam_complaint')).toBe(true);

    // El super admin no puede quitar una baja por queja de spam (decisión 13);
    // solo el propio usuario desde su perfil.
    const blocked = await http()
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/platform-news`)
      .set(auth())
      .send({ subscribed: true });
    expect(blocked.status).toBe(400);
    expect(blocked.body.code).toBe('platform_news_spam_complaint');
    expect(await db.platformNewsOptOut.count({ where: { email: lower(owner) } })).toBe(1);
    expect(notices[0]!.link).toBe(`/admin/tenants/${owner.tenantId}`);

    // «Marcó spam» en Correos enviados.
    const list = await http()
      .get(`/admin/email-log?status=complained&search=${encodeURIComponent(lower(owner))}`)
      .set(auth())
      .expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(row.id);
    expect(list.body.items[0].complainedAt).toBeTruthy();

    // El siguiente comercial ya no le llega.
    // Sin nadie a quien enviarlo, el anuncio no se da por enviado (400).
    const next = await commercial([owner.tenantId], 'Segunda oferta');
    expect(next.status).toBe(400);
    expect(next.body.code).toBe('announcement_no_recipients');
    expect((await jobsTo(owner.email)).some((j) => j.data.subject === 'Segunda oferta')).toBe(
      false,
    );

    // El usuario sí puede volver a activarlo desde su perfil.
    await http()
      .put('/me/email-notices/platform-news')
      .set({ Authorization: `Bearer ${owner.accessToken}` })
      .send({ subscribed: true })
      .expect(200);
    expect(await db.platformNewsOptOut.count({ where: { email: lower(owner) } })).toBe(0);
  });

  it('la baja va por dirección: vale para todas las cuentas con ese email y para el resumen mensual', async () => {
    const a = await registerVerifiedUser(app, 'bajdira');
    const b = await registerVerifiedUser(app, 'bajdirb');
    // El mismo email es propietario en los dos tenants.
    await db.user.update({ where: { id: b.userId }, data: { email: lower(a) } });

    const first = await commercial([a.tenantId], 'Primera oferta');
    expect(first.body.recipients).toBe(1);
    const job = (await jobsTo(a.email)).find((j) => j.data.subject === 'Primera oferta');
    const unsub = /\/unsubscribe\/([^\s]+)/.exec(String(job?.data.text))?.[1];
    expect(unsub).toBeDefined();
    const info = await http().get(`/public/unsubscribe/${unsub}`).expect(200);
    expect(info.body).toMatchObject({ audience: 'platform', unsubscribed: false });
    await http().post(`/public/unsubscribe/${unsub}`).expect(200);

    // El otro tenant tampoco le escribe ofertas.
    const second = await commercial([a.tenantId, b.tenantId], 'Otra oferta');
    expect(second.status).toBe(400);
    expect(second.body.code).toBe('announcement_no_recipients');
    expect((await jobsTo(a.email)).some((j) => j.data.subject === 'Otra oferta')).toBe(false);

    // Ni el resumen mensual de novedades.
    const digest = app.get(ProductUpdatesDigestService);
    await db.productUpdate.create({
      data: {
        title: `Novedad bajas ${Date.now()}`,
        body: 'Algo nuevo',
        category: 'new',
        publishedAt: new Date('2019-03-10T10:00:00.000Z'),
        firstPublishedAt: new Date('2019-03-10T10:00:00.000Z'),
      },
    });
    await digest.sendMonthly(new Date('2019-04-02T09:00:00.000Z'));
    const users = await db.user.findMany({
      where: { id: { in: [a.userId, b.userId] } },
      select: { productUpdatesDigestMonth: true },
    });
    expect(users.every((u) => u.productUpdatesDigestMonth === null)).toBe(true);
    await db.productUpdate.deleteMany({ where: { title: { startsWith: 'Novedad bajas ' } } });

    // El enlace del resumen apunta a la misma baja.
    const digestToken = digest.unsubscribeToken(b.userId);
    const dInfo = await http()
      .get(`/public/product-updates-digest/unsubscribe/${digestToken}`)
      .expect(200);
    expect(dInfo.body.unsubscribed).toBe(true);
  });

  it('el usuario ve y deshace la baja en su perfil; el super admin, en la ficha del tenant', async () => {
    const owner = await registerVerifiedUser(app, 'bajperfil');
    const me = { Authorization: `Bearer ${owner.accessToken}` };

    const initial = await http().get('/me/email-notices').set(me).expect(200);
    expect(initial.body.platformNews).toMatchObject({ subscribed: true, optOut: null });

    const off = await http()
      .put('/me/email-notices/platform-news')
      .set(me)
      .send({ subscribed: false })
      .expect(200);
    expect(off.body.platformNews.subscribed).toBe(false);
    expect(off.body.platformNews.optOut.source).toBe('profile');
    expect(off.body.notices.product_updates_digest).toBe(false);

    // En la ficha del tenant.
    const users = await http()
      .get(`/admin/tenants/${owner.tenantId}/users`)
      .set(auth())
      .expect(200);
    const row = users.body.find((u: { id: string }) => u.id === owner.userId);
    expect(row.platformNewsOptOut.source).toBe('profile');

    // Soporte no la deshace; el superadmin sí, y queda en el registro.
    await http()
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/platform-news`)
      .set({ Authorization: `Bearer ${supportToken}` })
      .send({ subscribed: true })
      .expect(403);
    await http()
      .post(`/admin/tenants/${owner.tenantId}/users/${owner.userId}/platform-news`)
      .set(auth())
      .send({ subscribed: true })
      .expect(200);
    expect(await db.platformNewsOptOut.count({ where: { email: lower(owner) } })).toBe(0);
    expect(
      await db.superAdminAuditLog.count({
        where: { action: 'admin.user.platform_news_opted_in', targetId: owner.userId },
      }),
    ).toBe(1);

    // La antigua preferencia del resumen también va a la baja única.
    const viaPatch = await http()
      .patch('/me/email-notices')
      .set(me)
      .send({ product_updates_digest: false })
      .expect(200);
    expect(viaPatch.body.platformNews.subscribed).toBe(false);
    await http()
      .put('/me/email-notices/platform-news')
      .set(me)
      .send({ subscribed: true })
      .expect(200);
    expect(await db.platformNewsOptOut.count({ where: { email: lower(owner) } })).toBe(0);
  });

  it('el playbook de retención es comercial: con baja de un clic y nunca a quien se dio de baja', async () => {
    const out = await registerVerifiedUser(app, 'bajplayout');
    await db.platformNewsOptOut.create({ data: { email: lower(out), source: 'profile' } });
    const preview = await http()
      .post(`/admin/tenants/${out.tenantId}/retention-playbook/preview`)
      .set(auth())
      .send({})
      .expect(200);
    expect(preview.body.recipients).toEqual([]);
    expect(preview.body.optedOut).toEqual([lower(out)]);
    const none = await http()
      .post(`/admin/tenants/${out.tenantId}/retention-playbook`)
      .set(auth())
      .send({})
      .expect(200);
    expect(none.body.emailRecipients).toBe(0);
    expect(await jobsTo(out.email)).toHaveLength(0);

    const ok = await registerVerifiedUser(app, 'bajplayok');
    const sent = await http()
      .post(`/admin/tenants/${ok.tenantId}/retention-playbook`)
      .set(auth())
      .send({})
      .expect(200);
    expect(sent.body.emailRecipients).toBe(1);
    const [job] = await jobsTo(ok.email);
    expect((job?.data.headers as Record<string, string>)['List-Unsubscribe']).toContain(
      '/public/unsubscribe/',
    );
    expect(String(job?.data.text)).toContain('Darme de baja de las novedades y ofertas');
  });

  it('reenviar un comercial desde Correos enviados respeta la baja y lleva la baja de un clic', async () => {
    const owner = await registerVerifiedUser(app, 'bajresend');
    const html =
      '<p>Oferta</p><a href="http://localhost:3000/unsubscribe/u.abc.firma">Darme de baja</a>';
    const row = await db.platformEmailLog.create({
      data: {
        tenantId: owner.tenantId,
        recipient: lower(owner),
        subject: 'Oferta reenviable',
        bodyText: 'Oferta',
        bodyHtml: html,
        kind: 'admin_message',
        category: 'admin_messages',
        status: 'delivered',
      },
    });
    const email = app.get(EmailService);
    const spy = jest
      .spyOn(email, 'sendRendered')
      .mockResolvedValue({ providerMessageId: 'x', suppressed: null } as never);
    try {
      await http().post(`/admin/email-log/${row.id}/resend`).set(auth()).expect(200);
      expect(spy).toHaveBeenCalledTimes(1);
      const args = spy.mock.calls[0]![0];
      expect(args.headers?.['List-Unsubscribe']).toContain('/v1/public/unsubscribe/u.abc.firma');

      await db.platformNewsOptOut.create({ data: { email: lower(owner), source: 'profile' } });
      const refused = await http().post(`/admin/email-log/${row.id}/resend`).set(auth());
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('recipient_opted_out');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
