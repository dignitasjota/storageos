import { getQueueToken } from '@nestjs/bullmq';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { PlatformNpsService } from '../src/modules/admin/platform-nps.service';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const ADMIN_EMAIL = 'comun2-nps@storageos.local';

interface Job {
  id?: string;
  data: Record<string, unknown>;
}
interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
  addBulk: (jobs: unknown[]) => Promise<unknown>;
}

describe('Encuestas NPS: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let queue: TestQueue;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const jobs = () => queue.getJobs(['paused', 'waiting', 'prioritized']);

  async function tenant(
    prefix: string,
    patch: { exempt?: boolean; expired?: boolean; tag?: string } = {},
  ) {
    const u = await registerVerifiedUser(app, prefix);
    await db.tenant.update({
      where: { id: u.tenantId },
      data: {
        tags: [patch.tag ?? 'e2e-nps2-x'],
        status: 'active',
        billingExempt: !!patch.exempt,
      },
    });
    await db.tenantSubscription.updateMany({
      where: { tenantId: u.tenantId },
      data: { status: patch.expired ? 'expired' : 'active' },
    });
    return u;
  }
  const create = async (name: string, seg: Record<string, unknown>) => {
    const res = await request(app.getHttpServer())
      .post('/admin/nps-surveys')
      .set(auth())
      .send({ name, segment: seg })
      .expect(201);
    return res.body.id as string;
  };
  const tokenFor = async (email: string) => {
    const job = (await jobs()).find(
      (j) => j.data.to === email.toLowerCase() && String(j.data.text).includes('/nps/'),
    );
    return /\/nps\/([^\s)?]+)/.exec(String(job?.data.text))?.[1] as string;
  };

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin NPS2',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    queue = app.get<TestQueue>(getQueueToken('email'), { strict: false });
    await queue.pause();
    const login = await request(app.getHttpServer())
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
    await db.platformNpsSurvey.deleteMany({ where: { name: { startsWith: 'e2e-' } } });
    await db.platformNewsOptOut.deleteMany({ where: { email: { contains: 'nps2' } } });
    await db.emailSuppression.deleteMany({ where: { email: { contains: 'nps2' } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('un fallo al encolar deja la encuesta reanudable, sin duplicar ni perder', async () => {
    const a = await tenant('nps2a', { tag: 'e2e-nps2-re' });
    const b = await tenant('nps2b', { tag: 'e2e-nps2-re' });
    const id = await create('e2e-reanudar', { audience: 'all', tag: 'e2e-nps2-re' });
    const svcQueue = (app.get(PlatformNpsService) as unknown as { emailQueue: TestQueue })
      .emailQueue;
    const spy = jest.spyOn(svcQueue, 'addBulk').mockRejectedValueOnce(new Error('redis caído'));
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(500);
    spy.mockRestore();
    const mid = await request(app.getHttpServer())
      .get(`/admin/nps-surveys/${id}`)
      .set(auth())
      .expect(200);
    expect(mid.body.status).toBe('sent');
    expect(mid.body.sent).toBe(2);
    expect(mid.body.pendingToSend).toBe(2);

    const resumed = await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(200);
    expect(resumed.body.pendingToSend).toBe(0);
    const mine = (await jobs()).filter(
      (j) => j.data.to === a.email.toLowerCase() || j.data.to === b.email.toLowerCase(),
    );
    expect(mine.filter((j) => j.data.kind === 'nps_survey')).toHaveLength(2);
    // Con todo enviado, no hay nada que reanudar.
    const again = await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(400);
    expect(again.body.code ?? again.body.error?.code).toBe('survey_already_sent');
  });

  it('cambiar la nota conserva el comentario; vacío lo borra', async () => {
    const u = await tenant('nps2c');
    const id = await create('e2e-comentario', { audience: 'all', tenantIds: [u.tenantId] });
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(200);
    const t = await tokenFor(u.email);
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${t}`)
      .send({ score: 3, comment: 'Faltan informes' })
      .expect(200);
    const reopened = await request(app.getHttpServer())
      .get(`/public/platform-nps/${t}`)
      .expect(200);
    expect(reopened.body.comment).toBe('Faltan informes');
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${t}`)
      .send({ score: 9 })
      .expect(200);
    const kept = await request(app.getHttpServer()).get(`/public/platform-nps/${t}`).expect(200);
    expect(kept.body.comment).toBe('Faltan informes');
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${t}`)
      .send({ score: 9, comment: '' })
      .expect(200);
    const cleared = await request(app.getHttpServer()).get(`/public/platform-nps/${t}`).expect(200);
    expect(cleared.body.comment).toBeNull();
  });

  it('exentas y pruebas sin pagar fuera por defecto; baja y bloqueo respetados; recuento = envío', async () => {
    const tag = 'e2e-nps2-pub';
    const segment = { audience: 'all' as const, tag };
    const paying = await tenant('nps2p', { tag });
    const exempt = await tenant('nps2x', { tag, exempt: true });
    const readOnly = await tenant('nps2r', { tag, expired: true });
    const optedOut = await tenant('nps2o', { tag });
    const blocked = await tenant('nps2k', { tag });
    await db.platformNewsOptOut.create({
      data: { email: optedOut.email.toLowerCase(), source: 'spam_complaint' },
    });
    await db.emailSuppression.create({
      data: { email: blocked.email.toLowerCase(), scope: 'all', reason: 'hard_bounce' },
    });

    const pv = await request(app.getHttpServer())
      .post('/admin/nps-surveys/preview')
      .set(auth())
      .send({ segment })
      .expect(200);
    expect(pv.body.recipients).toBe(1);
    expect(pv.body.exempt).toBe(1);
    expect(pv.body.optedOut).toBe(1);
    expect(pv.body.blocked).toBe(1);

    const id = await create('e2e-publico', segment);
    const sent = await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(200);
    expect(sent.body.sent).toBe(pv.body.recipients);
    const all = await jobs();
    const to = (e: string) => all.filter((j) => j.data.to === e.toLowerCase());
    expect(to(paying.email).some((j) => j.data.kind === 'nps_survey')).toBe(true);
    // El correo lleva su baja de un clic.
    const mail = to(paying.email).find((j) => j.data.kind === 'nps_survey');
    expect(String(mail?.data.text)).toContain('/unsubscribe/');
    expect((mail?.data.headers as Record<string, string>)['List-Unsubscribe-Post']).toBeDefined();
    for (const u of [exempt, readOnly, optedOut, blocked]) {
      expect(to(u.email).some((j) => j.data.kind === 'nps_survey')).toBe(false);
    }

    // Con la casilla de exentas, entran.
    const withExempt = await request(app.getHttpServer())
      .post('/admin/nps-surveys/preview')
      .set(auth())
      .send({ segment: { ...segment, includeExempt: true } })
      .expect(200);
    expect(withExempt.body.recipients).toBe(2);
  });

  it('un público vacío no se envía y se puede cerrar solo lo enviado', async () => {
    const id = await create('e2e-vacio', { audience: 'all', tag: 'e2e-nadie-nps2' });
    const empty = await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(400);
    expect(JSON.stringify(empty.body)).toContain('announcement_no_recipients');
    const draft = await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/close`)
      .set(auth())
      .expect(400);
    expect(JSON.stringify(draft.body)).toContain('survey_not_open');
    const list = await request(app.getHttpServer())
      .get('/admin/nps-surveys')
      .set(auth())
      .expect(200);
    expect(list.body.find((s: { id: string }) => s.id === id).status).toBe('draft');
  });

  it('acciones en el registro, nota baja avisa y queda en la ficha, enlace muerto tras anonimizar', async () => {
    const u = await tenant('nps2l');
    const id = await create('e2e-registro', { audience: 'all', tenantIds: [u.tenantId] });
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/send`)
      .set(auth())
      .expect(200);
    const t = await tokenFor(u.email);
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${t}`)
      .send({ score: 2, comment: 'Mal' })
      .expect(200);

    const note = await db.superAdminNotification.findFirst({
      where: { type: 'nps.low_score', link: { contains: id } },
    });
    expect(note).not.toBeNull();
    const inter = await db.tenantInteraction.findFirst({
      where: { tenantId: u.tenantId, link: { contains: id } },
    });
    expect(inter?.content).toContain('nota 2');

    const hoy = await request(app.getHttpServer())
      .get('/admin/today?fresh=1')
      .set(auth())
      .expect(200);
    const row = hoy.body.npsNegative.find((n: { tenantId: string }) => n.tenantId === u.tenantId);
    expect(row.surveyId).toBe(id);

    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/close`)
      .set(auth())
      .expect(200);
    await request(app.getHttpServer()).delete(`/admin/nps-surveys/${id}`).set(auth()).expect(204);
    await new Promise((r) => setTimeout(r, 1500));
    const logs = await db.superAdminAuditLog.findMany({
      where: { action: { startsWith: 'admin.nps.' } },
      select: { action: true },
    });
    const actions = new Set(logs.map((l) => l.action));
    for (const a of [
      'admin.nps.created',
      'admin.nps.sent',
      'admin.nps.closed',
      'admin.nps.deleted',
    ]) {
      expect(actions.has(a)).toBe(true);
    }

    // Tenant anonimizado: el enlace de otra encuesta ya no entra texto nuevo.
    const u2 = await tenant('nps2m');
    const id2 = await create('e2e-anon', { audience: 'all', tenantIds: [u2.tenantId] });
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id2}/send`)
      .set(auth())
      .expect(200);
    const t2 = await tokenFor(u2.email);
    await db.tenant.update({
      where: { id: u2.tenantId },
      data: { status: 'cancelled', deletedAt: new Date() },
    });
    await request(app.getHttpServer()).get(`/public/platform-nps/${t2}`).expect(404);
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${t2}`)
      .send({ score: 0, comment: 'Soy Pedro, 600 000 000' })
      .expect(404);
  });
});
