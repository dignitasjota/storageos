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
const ADMIN_EMAIL = 'mejoras-nps@storageos.local';

interface Job {
  id?: string;
  data: Record<string, unknown>;
}
interface TestQueue {
  pause: () => Promise<void>;
  obliterate: (opts: { force: boolean }) => Promise<void>;
  getJobs: (types: string[]) => Promise<Job[]>;
}

describe('Encuestas NPS: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let token: string;
  let queue: TestQueue;
  let svc: PlatformNpsService;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const jobs = () => queue.getJobs(['paused', 'waiting', 'prioritized']);
  const DAY = 86_400_000;

  async function tenant(prefix: string, tag: string) {
    const u = await registerVerifiedUser(app, prefix);
    await db.tenant.update({ where: { id: u.tenantId }, data: { tags: [tag], status: 'active' } });
    await db.tenantSubscription.updateMany({
      where: { tenantId: u.tenantId },
      data: { status: 'active' },
    });
    return u;
  }
  const create = async (name: string, seg: Record<string, unknown>) =>
    (
      await request(app.getHttpServer())
        .post('/admin/nps-surveys')
        .set(auth())
        .send({ name, segment: seg })
        .expect(201)
    ).body.id as string;
  const send = (id: string) =>
    request(app.getHttpServer()).post(`/admin/nps-surveys/${id}/send`).set(auth()).expect(200);
  const mailOf = async (email: string, kind = 'nps_survey') =>
    (await jobs()).filter((j) => j.data.to === email.toLowerCase() && j.data.kind === kind);
  const tokenFor = async (email: string) =>
    /\/nps\/([^\s)?]+)/.exec(String((await mailOf(email))[0]?.data.text))?.[1] as string;
  const responseIdOf = async (surveyId: string, tenantId: string) =>
    (await db.platformNpsResponse.findFirstOrThrow({ where: { surveyId, tenantId } })).id;

  beforeAll(async () => {
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.superAdmin.create({
      data: {
        email: ADMIN_EMAIL,
        passwordHash: await argonHash('AdminTest!23'),
        fullName: 'Admin NPS mejoras',
        role: 'superadmin',
      },
    });
    app = await createTestApp();
    svc = app.get(PlatformNpsService);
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
    await db.platformNpsSurvey.deleteMany({ where: { name: { startsWith: 'e2e-m-' } } });
    await db.platformNewsOptOut.deleteMany({ where: { email: { contains: 'npsm' } } });
    await db.superAdmin.deleteMany({ where: { email: ADMIN_EMAIL } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('el correo trae las notas 0-10 con un clic y el botón', async () => {
    const u = await tenant('npsma', 'e2e-npsm-a');
    const id = await create('e2e-m-clic', { audience: 'all', tenantIds: [u.tenantId] });
    await send(id);
    const text = String((await mailOf(u.email))[0]?.data.text);
    for (let n = 0; n <= 10; n++) expect(text).toContain(`?s=${n}`);
    const html = String((await mailOf(u.email))[0]?.data.html);
    expect(html).toContain('?s=10');
    // Un clic registra la nota (la página lo hace con el mismo POST público).
    const t = await tokenFor(u.email);
    const res = await request(app.getHttpServer())
      .post(`/public/platform-nps/${t}`)
      .send({ score: 8 })
      .expect(200);
    expect(res.body.score).toBe(8);
  });

  it('crear seguimiento desde una nota baja, una sola vez y no desde una alta', async () => {
    const low = await tenant('npsmb', 'e2e-npsm-b');
    const high = await tenant('npsmc', 'e2e-npsm-b');
    const id = await create('e2e-m-seg', { audience: 'all', tag: 'e2e-npsm-b' });
    await send(id);
    for (const [u, score] of [
      [low, 2],
      [high, 10],
    ] as const) {
      await request(app.getHttpServer())
        .post(`/public/platform-nps/${await tokenFor(u.email)}`)
        .send({ score, comment: 'Comentario de prueba' })
        .expect(200);
    }
    const lowId = await responseIdOf(id, low.tenantId);
    const highId = await responseIdOf(id, high.tenantId);
    const url = (r: string) => `/admin/nps-surveys/answers/${r}/followup`;
    const created = await request(app.getHttpServer()).post(url(lowId)).set(auth()).expect(201);
    expect(created.body.title).toContain('nota 2');
    const dup = await request(app.getHttpServer()).post(url(lowId)).set(auth()).expect(400);
    expect(JSON.stringify(dup.body)).toContain('followup_exists');
    const notLow = await request(app.getHttpServer()).post(url(highId)).set(auth()).expect(400);
    expect(JSON.stringify(notLow.body)).toContain('answer_not_low');
    const detail = await request(app.getHttpServer())
      .get(`/admin/nps-surveys/${id}`)
      .set(auth())
      .expect(200);
    const row = detail.body.answers.find((a: { tenantId: string }) => a.tenantId === low.tenantId);
    expect(row.followupId).toBe(created.body.id);
    expect(await db.tenantFollowup.count({ where: { tenantId: low.tenantId } })).toBe(1);
  });

  it('recordatorio único: solo a quien no contestó, respetando baja y sin repetir', async () => {
    const tag = 'e2e-npsm-r';
    const silent = await tenant('npsmd', tag);
    const answered = await tenant('npsme', tag);
    const optedOut = await tenant('npsmf', tag);
    const id = await create('e2e-m-rec', { audience: 'all', tag });
    await send(id);
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/settings`)
      .set(auth())
      .send({ reminderDays: 3 })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/settings`)
      .set(auth())
      .send({ reminderDays: 99 })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/public/platform-nps/${await tokenFor(answered.email)}`)
      .send({ score: 9 })
      .expect(200);
    // Aún no ha pasado el plazo.
    expect(await svc.sendReminders()).toBe(0);
    await db.platformNpsResponse.updateMany({
      where: { surveyId: id },
      data: { queuedAt: new Date(Date.now() - 5 * DAY) },
    });
    await db.platformNewsOptOut.create({
      data: { email: optedOut.email.toLowerCase(), source: 'user' },
    });
    expect(await svc.sendReminders()).toBe(1);
    expect(await mailOf(silent.email)).toHaveLength(2);
    expect(await mailOf(answered.email)).toHaveLength(1);
    expect(await mailOf(optedOut.email)).toHaveLength(1);
    expect(await svc.sendReminders()).toBe(0);
    const list = await request(app.getHttpServer()).get('/admin/nps-surveys').set(auth());
    expect(list.body.find((s: { id: string }) => s.id === id).reminded).toBeGreaterThanOrEqual(1);
  });

  it('encuesta continua: 30 días tras el primer pago, cada 6 meses y sin duplicar', async () => {
    const tag = 'e2e-npsm-c';
    const first = await tenant('npsmg', tag);
    const id = await create('e2e-m-cont', { audience: 'all', tag });
    await send(id);
    await request(app.getHttpServer())
      .post(`/admin/nps-surveys/${id}/settings`)
      .set(auth())
      .send({ continuous: true })
      .expect(200);
    const old = await tenant('npsmh', tag);
    const recent = await tenant('npsmi', tag);
    const pay = (tenantId: string, days: number) =>
      db.tenantSubscriptionPayment.create({
        data: { tenantId, amount: 29, status: 'paid', paidAt: new Date(Date.now() - days * DAY) },
      });
    await pay(old.tenantId, 40);
    await pay(recent.tenantId, 10);
    // El primero no tiene ningún pago: tampoco entra.
    expect(await svc.runContinuous()).toBe(1);
    const rows = await db.platformNpsResponse.findMany({ where: { surveyId: id } });
    expect(rows.filter((r) => r.tenantId === old.tenantId)).toHaveLength(1);
    expect(rows.some((r) => r.tenantId === recent.tenantId)).toBe(false);
    expect(rows.some((r) => r.tenantId === first.tenantId && r.round > 1)).toBe(false);
    expect(await mailOf(old.email)).toHaveLength(1);
    // Sin duplicar.
    expect(await svc.runContinuous()).toBe(0);
    // Pasados 6 meses sin contestar, nueva ronda.
    const sevenMonths = new Date(Date.now() - 215 * DAY);
    await db.platformNpsResponse.updateMany({
      where: { surveyId: id, tenantId: old.tenantId },
      data: { createdAt: sevenMonths },
    });
    expect(await svc.runContinuous()).toBe(1);
    const rounds = await db.platformNpsResponse.findMany({
      where: { surveyId: id, tenantId: old.tenantId },
      orderBy: { round: 'asc' },
    });
    expect(rounds.map((r) => r.round)).toEqual([1, 2]);
  });
});
