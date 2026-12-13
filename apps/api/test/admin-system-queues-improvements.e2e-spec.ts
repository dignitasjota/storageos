import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { QueueInspectorService } from '../src/modules/admin/queue-inspector.service';
import { SystemWatchService } from '../src/modules/admin/system-watch.service';
import { CronMonitorService } from '../src/modules/cron-monitor/cron-monitor.service';
import { QUEUE_BILLING } from '../src/modules/queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../src/modules/queues/workers-heartbeat.cron';

import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const PASSWORD = 'AdminTest!23';
const RUN = Date.now().toString(36);
const EMAILS = {
  superadmin: `sysup-super-${RUN}@storageos.local`,
  support: `sysup-support-${RUN}@storageos.local`,
};
const HOUR = 3_600_000;
const MINUTE = 60_000;

/** Un `CronJob` mínimo para el monitor. */
function fakeCron(periodMs = 24 * HOUR) {
  const at = (ms: number) => ({ toMillis: () => ms, toJSDate: () => new Date(ms) });
  return {
    cronTime: { source: '0 3 * * *', timeZone: 'Europe/Madrid' },
    nextDate: () => at(Date.now() + periodMs),
    nextDates: () => [at(Date.now() + periodMs), at(Date.now() + 2 * periodMs)],
  } as never;
}

describe('Sistema y colas: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  let supportAuth: { Authorization: string };
  let inspector: QueueInspectorService;
  let watch: SystemWatchService;
  const server = () => app.getHttpServer();
  const cronNames: string[] = [];

  async function login(email: string) {
    const res = await request(server())
      .post('/admin/auth/login')
      .send({ email, password: PASSWORD });
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  const redis = () => app.get<Queue>(getQueueToken(QUEUE_BILLING)).client;

  /** Sin avisos reservados de pasadas anteriores. */
  const forgetAlerts = async () => {
    await db.securityAlertState.deleteMany({ where: { kind: 'system' } });
    await db.platformAlertIncident.deleteMany({ where: { alertType: 'system' } });
  };

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    for (const [role, email] of Object.entries(EMAILS)) {
      await db.superAdmin.create({
        data: {
          email,
          passwordHash: await argonHash(PASSWORD),
          fullName: `Mejoras ${role}`,
          role: role as 'superadmin' | 'support',
        },
      });
    }
    app = await createTestApp();
    inspector = app.get(QueueInspectorService);
    watch = app.get(SystemWatchService);
    auth = await login(EMAILS.superadmin);
    supportAuth = await login(EMAILS.support);
    await db.systemMaintenance.deleteMany();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.systemMaintenance.deleteMany();
    await db.cronHeartbeat.deleteMany({ where: { name: { in: cronNames } } });
  });

  afterAll(async () => {
    await forgetAlerts();
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: { in: Object.values(EMAILS) } } });
    await db.$disconnect();
  });

  it('cada tarea recuerda sus últimas ejecuciones, la más nueva primero', async () => {
    const name = `sysup-historial-${RUN}`;
    cronNames.push(name);
    const monitor = app.get(CronMonitorService);
    for (let i = 0; i < 17; i++) await monitor.track(name, fakeCron(), async () => undefined);
    await monitor.track(name, fakeCron(), async () => {
      new Logger('Prueba').error('Sin disco');
    });
    const res = await request(server()).get('/admin/crons').set(auth).expect(200);
    const cron = res.body.find((c: { name: string }) => c.name === name);
    expect(cron.history).toHaveLength(15);
    expect(cron.history[0]).toMatchObject({ status: 'error', error: 'Sin disco' });
    expect(cron.history[1]).toMatchObject({ status: 'ok', error: null });
    expect(cron.history[0].durationMs).toEqual(expect.any(Number));
  });

  it('una ejecución perdida queda en el historial, y varias avisan en una sola frase', async () => {
    const names = [`sysup-p1-${RUN}`, `sysup-p2-${RUN}`];
    cronNames.push(...names);
    const expected = new Date(Date.now() - 3 * HOUR);
    const monitor = app.get(CronMonitorService) as unknown as {
      register: (n: string, j: never) => Promise<void>;
    };
    for (const name of names) {
      await db.cronHeartbeat.create({
        data: {
          name,
          process: 'api',
          processes: ['api'],
          expression: '0 3 * * *',
          nextRunAt: expected,
        },
      });
      await monitor.register(name, fakeCron());
    }
    const row = await db.cronHeartbeat.findUniqueOrThrow({ where: { name: names[0]! } });
    expect(row.history).toEqual([
      { at: expected.toISOString(), status: 'missed', durationMs: null, error: null },
    ]);

    await forgetAlerts();
    const { problems } = await watch.check();
    const lines = problems.filter((p) => names.some((n) => p.includes(n)));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('no llegaron a ejecutarse');
    expect(lines[0]).toContain(names[0]);
    expect(lines[0]).toContain(names[1]);
  });

  it('en modo mantenimiento no avisa; al caducar, avisa de lo que sigue mal', async () => {
    await forgetAlerts();
    jest
      .spyOn(inspector, 'memory')
      .mockResolvedValue({ usedBytes: 450 * 1048576, maxBytes: 512 * 1048576, pct: 88 });

    await request(server())
      .post('/admin/system-maintenance')
      .set(supportAuth)
      .send({ minutes: 30 })
      .expect(403);
    await request(server())
      .post('/admin/system-maintenance')
      .set(auth)
      .send({ minutes: 600 })
      .expect(400);
    const started = await request(server())
      .post('/admin/system-maintenance')
      .set(auth)
      .send({ minutes: 30, note: 'Despliegue' })
      .expect(200);
    expect(started.body).toMatchObject({
      active: true,
      note: 'Despliegue',
      startedBy: 'Mejoras superadmin',
    });
    // Soporte puede verlo.
    const seen = await request(server())
      .get('/admin/system-maintenance')
      .set(supportAuth)
      .expect(200);
    expect(seen.body.active).toBe(true);

    expect((await watch.check()).problems).toEqual([]);
    expect(await db.platformAlertIncident.count({ where: { alertType: 'system' } })).toBe(0);

    // Caduca solo.
    const since = new Date();
    const after = await watch.check(new Date(Date.now() + 31 * MINUTE));
    expect(after.problems.some((p) => p.includes('88 % de su memoria'))).toBe(true);
    const notice = await db.superAdminNotification.findFirstOrThrow({
      where: { type: 'system.attention', createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
    });
    expect(notice.title).toBe('Tras el mantenimiento, hay que revisar el sistema');

    expect(
      await db.superAdminAuditLog.count({
        where: {
          action: 'admin.system.maintenance_started',
          superAdmin: { email: EMAILS.superadmin },
        },
      }),
    ).toBe(1);
  });

  it('el mantenimiento se puede terminar antes', async () => {
    await request(server())
      .post('/admin/system-maintenance')
      .set(auth)
      .send({ minutes: 60 })
      .expect(200);
    await request(server()).delete('/admin/system-maintenance').set(supportAuth).expect(403);
    const res = await request(server()).delete('/admin/system-maintenance').set(auth).expect(200);
    expect(res.body.active).toBe(false);
  });

  it('con Redis lleno y el worker callado sale un solo aviso', async () => {
    await forgetAlerts();
    jest
      .spyOn(inspector, 'memory')
      .mockResolvedValue({ usedBytes: 510 * 1048576, maxBytes: 512 * 1048576, pct: 99 });
    const client = await redis();
    await client.del(WORKERS_HEARTBEAT_KEY);
    try {
      const { problems } = await watch.check();
      expect(problems.some((p) => p.startsWith('El worker no da señales de vida'))).toBe(false);
      expect(problems.some((p) => p.includes('99 %') && p.includes('El worker no puede'))).toBe(
        true,
      );
    } finally {
      await client.set(WORKERS_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 180);
    }
  });

  it('una cola que no para de crecer avisa y se ve en la pantalla', async () => {
    await forgetAlerts();
    const client = await redis();
    await client.set(WORKERS_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 180);
    await client.del('admin:queue-waiting:reports');
    const queue = inspector.byName('reports');
    const waiting = jest.spyOn(queue, 'getWaitingCount');
    jest.spyOn(queue, 'getWorkersCount').mockResolvedValue(1);
    jest.spyOn(queue, 'getJobs').mockResolvedValue([]);
    const start = Date.now() - 30 * MINUTE;
    let problems: string[] = [];
    try {
      for (const [i, n] of [120, 180, 260, 400].entries()) {
        waiting.mockResolvedValue(n);
        ({ problems } = await watch.check(new Date(start + i * 10 * MINUTE)));
      }
      expect(problems.some((p) => p.includes('lleva un rato creciendo'))).toBe(true);

      const list = await request(server()).get('/admin/queues').set(auth).expect(200);
      const row = list.body.find((q: { name: string }) => q.name === 'reports');
      expect(row.issues.some((p: string) => p.includes('lleva un rato creciendo'))).toBe(true);
    } finally {
      await client.del('admin:queue-waiting:reports');
    }
  });

  it('la tarjeta de Redis dice cuánta memoria usa', async () => {
    jest
      .spyOn(inspector, 'memory')
      .mockResolvedValue({ usedBytes: 100 * 1048576, maxBytes: 512 * 1048576, pct: 20 });
    const res = await request(server()).get('/admin/system-health').set(auth).expect(200);
    const card = res.body.services.find((s: { key: string }) => s.key === 'redis');
    expect(card).toMatchObject({ usagePct: 20, warning: false });
  });
});
