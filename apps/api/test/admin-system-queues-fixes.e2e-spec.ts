import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { hash as argonHash } from '@node-rs/argon2';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AdminTodayService } from '../src/modules/admin/admin-today.service';
import { QueueInspectorService } from '../src/modules/admin/queue-inspector.service';
import { SystemWatchService } from '../src/modules/admin/system-watch.service';
import { CommunicationsProcessor } from '../src/modules/communications/communications.processor';
import { CronMonitorService } from '../src/modules/cron-monitor/cron-monitor.service';
import { EmailSendProcessor } from '../src/modules/email/email-send.processor';
import { EmailService } from '../src/modules/email/email.service';
import { AutoChargeProcessor } from '../src/modules/payments/auto-charge.processor';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { QUEUE_BILLING } from '../src/modules/queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../src/modules/queues/workers-heartbeat.cron';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const PASSWORD = 'AdminTest!23';
const RUN = Date.now().toString(36);
const EMAILS = {
  superadmin: `sysfix-super-${RUN}@storageos.local`,
  support: `sysfix-support-${RUN}@storageos.local`,
};
const HOUR = 3_600_000;

/** Un trabajo fallido de mentira, con las fechas que interesen. */
function failedJob(id: string, failedAgo: number, extra: Record<string, unknown> = {}) {
  const at = Date.now() - failedAgo;
  return {
    id,
    name: 'generate',
    data: {},
    opts: {},
    attemptsMade: 3,
    timestamp: at,
    finishedOn: at,
    failedReason: 'Falló',
    isFailed: async () => true,
    retry: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

/** Un `CronJob` mínimo para el monitor. */
function fakeCron(periodMs = 24 * HOUR) {
  const at = (ms: number) => ({ toMillis: () => ms, toJSDate: () => new Date(ms) });
  return {
    cronTime: { source: '0 3 * * *', timeZone: 'Europe/Madrid' },
    nextDate: () => at(Date.now() + periodMs),
    nextDates: () => [at(Date.now() + periodMs), at(Date.now() + 2 * periodMs)],
  } as never;
}

describe('Sistema y colas: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let auth: { Authorization: string };
  let supportAuth: { Authorization: string };
  let inspector: QueueInspectorService;
  const server = () => app.getHttpServer();
  const cronNames: string[] = [];

  async function login(email: string) {
    const res = await request(server())
      .post('/admin/auth/login')
      .send({ email, password: PASSWORD });
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    for (const [role, email] of Object.entries(EMAILS)) {
      await db.superAdmin.create({
        data: {
          email,
          passwordHash: await argonHash(PASSWORD),
          fullName: `Sistema ${role}`,
          role: role as 'superadmin' | 'support',
        },
      });
    }
    app = await createTestApp();
    inspector = app.get(QueueInspectorService);
    auth = await login(EMAILS.superadmin);
    supportAuth = await login(EMAILS.support);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await db.cronHeartbeat.deleteMany({ where: { name: { in: cronNames } } });
    await db.platformAlertIncident.deleteMany({ where: { alertType: 'system' } });
    await db.securityAlertState.deleteMany({ where: { kind: 'system' } });
    await app.close();
    await db.superAdmin.deleteMany({ where: { email: { in: Object.values(EMAILS) } } });
    await db.$disconnect();
    await cleanupTestTenants();
  });

  it('«Reintentar» solo relanza lo de las últimas 24 h, una vez cada uno', async () => {
    const queue = inspector.byName('reports');
    const recent = failedJob('r1', HOUR);
    const other = failedJob('r2', 20 * HOUR);
    const old = failedJob('r3', 72 * HOUR);
    // La lista sigue devolviéndolos aunque se reintenten: no debe haber bucle.
    jest.spyOn(queue, 'getFailed').mockResolvedValue([recent, other, old] as unknown as Job[]);
    jest.spyOn(queue, 'getFailedCount').mockResolvedValue(3);

    const preview = await request(server())
      .get('/admin/queues/reports/retry-preview')
      .set(auth)
      .expect(200);
    expect(preview.body).toMatchObject({ total: 3, eligible: 2, older: 1, windowHours: 24 });
    expect(preview.body.oldestEligibleAt).toBeTruthy();

    const res = await request(server())
      .post('/admin/queues/reports/retry-failed')
      .set(auth)
      .expect(200);
    expect(res.body).toEqual({ retried: 2, older: 1, expired: 0 });
    expect(recent.retry).toHaveBeenCalledTimes(1);
    expect(other.retry).toHaveBeenCalledTimes(1);
    expect(old.retry).not.toHaveBeenCalled();

    // En el registro queda cuántos.
    const log = await db.superAdminAuditLog.findFirstOrThrow({
      where: { action: 'admin.queue.failed_retried' },
      orderBy: { occurredAt: 'desc' },
    });
    expect(log.changes).toMatchObject({ result: { retried: 2, older: 1 } });
  });

  it('lo caducado no se relanza en bloque', async () => {
    const queue = inspector.byName('email');
    const stale = failedJob('e1', HOUR, { name: 'email.send', timestamp: Date.now() - 80 * HOUR });
    jest.spyOn(queue, 'getFailed').mockResolvedValue([stale] as unknown as Job[]);
    jest.spyOn(queue, 'getFailedCount').mockResolvedValue(1);

    const res = await request(server())
      .post('/admin/queues/email/retry-failed')
      .set(auth)
      .expect(200);
    expect(res.body).toEqual({ retried: 0, older: 0, expired: 1 });
    expect(stale.retry).not.toHaveBeenCalled();
  });

  it('un correo caducado no se envía y queda anotado', async () => {
    const send = jest.spyOn(app.get(EmailService), 'sendRendered');
    const to = `caducado-${RUN}@e2e.local`;
    await app.get(EmailSendProcessor).process({
      id: `cad-${RUN}`,
      name: 'email.send',
      timestamp: Date.now() - 72 * HOUR,
      opts: {},
      attemptsMade: 0,
      data: { to, subject: 'Hace tres días', html: '<p>x</p>', text: 'x', aboutTenantId: null },
    } as never);
    expect(send).not.toHaveBeenCalled();
    const log = await db.platformEmailLog.findFirstOrThrow({ where: { recipient: to } });
    expect(log.status).toBe('failed');
    expect(log.errorMessage).toContain('Caducado');
    await db.platformEmailLog.delete({ where: { id: log.id } });
  });

  it('un mensaje a un inquilino caducado queda fallido sin salir; un cobro caducado no se hace', async () => {
    const owner = await registerVerifiedUser(app, 'sysfix');
    const comm = await db.communication.create({
      data: {
        tenantId: owner.tenantId,
        channel: 'email',
        status: 'pending',
        recipient: `inquilino-${RUN}@e2e.local`,
        subject: 'Recordatorio de hace semanas',
        bodyText: 'Debes 60 €',
        source: 'manual',
      },
    });
    const send = jest.spyOn(app.get(EmailService), 'sendRendered');
    await app.get(CommunicationsProcessor).process({
      name: 'dispatch',
      timestamp: Date.now() - 21 * 24 * HOUR,
      opts: {},
      data: { tenantId: owner.tenantId, communicationId: comm.id },
    } as never);
    const after = await db.communication.findUniqueOrThrow({ where: { id: comm.id } });
    expect(after.status).toBe('failed');
    expect(after.errorMessage).toContain('Caducado');
    expect(send).not.toHaveBeenCalled();

    const charge = jest.spyOn(app.get(PaymentsService), 'chargeInvoice');
    const result = await app.get(AutoChargeProcessor).process({
      name: 'auto-charge',
      timestamp: Date.now() - 72 * HOUR,
      opts: {},
      data: { tenantId: owner.tenantId, invoiceId: '00000000-0000-4000-8000-000000000009' },
    } as never);
    expect(result).toEqual({ charged: false, reason: 'expired' });
    expect(charge).not.toHaveBeenCalled();
  });

  it('una cola pausada enseña lo que espera y quién la pausó, y avisa si se olvida', async () => {
    const queue = inspector.byName('reports');
    await request(server()).post('/admin/queues/reports/pause').set(auth).expect(200);
    const job = await queue.add('desconocido', {});
    try {
      const list = await request(server()).get('/admin/queues').set(auth).expect(200);
      const row = list.body.find((q: { name: string }) => q.name === 'reports');
      expect(row.paused).toBe(true);
      expect(row.counts.waiting).toBeGreaterThanOrEqual(1);
      expect(row.pausedBy).toBe('Sistema superadmin');
      expect(row.label).toBe('Informes y exportaciones');

      const watch = app.get(SystemWatchService);
      const { problems } = await watch.check(new Date(Date.now() + 2 * HOUR));
      expect(problems.some((p) => p.includes('«Informes y exportaciones» lleva'))).toBe(true);
    } finally {
      await job.remove().catch(() => undefined);
      await request(server()).post('/admin/queues/reports/resume').set(auth).expect(200);
    }
  });

  it('los datos de un fallido salen tapados y mirarlos queda anotado', async () => {
    const queue = inspector.byName('email');
    const job = failedJob('m1', HOUR, {
      name: 'email.send',
      data: {
        to: 'persona@dominio.com',
        html: '<a href="https://x.test/nps/secreto">Vota</a>',
        aboutTenantId: '00000000-0000-4000-8000-000000000001',
      },
      failedReason: 'Rechazado persona@dominio.com',
    });
    jest.spyOn(queue, 'getFailed').mockResolvedValue([job] as unknown as Job[]);
    jest.spyOn(queue, 'getFailedCount').mockResolvedValue(1);
    jest.spyOn(queue, 'getJob').mockResolvedValue(job as unknown as Job);

    const page = await request(server()).get('/admin/queues/email/failed').set(auth).expect(200);
    expect(page.body.items[0].data).not.toContain('persona@dominio.com');
    expect(page.body.items[0].data).not.toContain('secreto');
    expect(page.body.items[0].data).toContain('00000000-0000-4000-8000-000000000001');

    // El motivo, en la lista que también ve soporte, sin el correo.
    const list = await request(server()).get('/admin/queues').set(supportAuth).expect(200);
    const email = list.body.find((q: { name: string }) => q.name === 'email');
    expect(email.recentFailed[0].failedReason).toBe('Rechazado (email)');

    await request(server()).get('/admin/queues/email/jobs/m1/data').set(supportAuth).expect(403);
    const raw = await request(server())
      .get('/admin/queues/email/jobs/m1/data')
      .set(auth)
      .expect(200);
    expect(raw.body.data).toContain('persona@dominio.com');

    const actions = await db.superAdminAuditLog.findMany({
      where: {
        action: { in: ['admin.queue.failed_viewed', 'admin.queue.job_data_viewed'] },
        superAdmin: { email: EMAILS.superadmin },
      },
    });
    expect(new Set(actions.map((a) => a.action)).size).toBe(2);
  });

  it('una tarea que falla deja de salir «Al día», avisa y se puede dar por vista', async () => {
    const name = `sysfix-falla-${RUN}`;
    cronNames.push(name);
    const monitor = app.get(CronMonitorService);
    // Como las tareas reales: atrapan el error y solo lo escriben en el log.
    await monitor.track(name, fakeCron(), async () => {
      new Logger('Prueba').error('No se pudo facturar');
    });
    const find = async () => {
      const res = await request(server()).get('/admin/crons').set(auth).expect(200);
      return res.body.find((c: { name: string }) => c.name === name);
    };
    expect(await find()).toMatchObject({
      status: 'failed',
      consecutiveFailures: 1,
      lastError: 'No se pudo facturar',
      timeZone: 'Europe/Madrid',
    });
    const { problems } = await app.get(SystemWatchService).check();
    expect(problems.some((p) => p.includes(name) && p.includes('No se pudo facturar'))).toBe(true);

    await request(server()).post(`/admin/crons/${name}/acknowledge`).set(supportAuth).expect(403);
    await request(server()).post(`/admin/crons/${name}/acknowledge`).set(auth).expect(200);
    expect((await find()).status).toBe('ok');

    await monitor.track(name, fakeCron(), async () => undefined);
    expect((await find()).lastSuccessAt).toBeTruthy();
  });

  it('la limpieza de webhooks avisa por su cuenta: la vigilancia no lo repite', async () => {
    const name = 'webhooks.deliveries.cleanup';
    cronNames.push(name);
    await app.get(CronMonitorService).track(name, fakeCron(), async () => {
      new Logger('Prueba').error('disco lleno');
    });
    const { problems } = await app.get(SystemWatchService).check();
    expect(problems.some((p) => p.includes(name))).toBe(false);
  });

  it('una tarea real que se dispara anota que terminó, y la que revienta, su error', async () => {
    const job = app.get(SchedulerRegistry).getCronJob('workers.heartbeat');
    const since = new Date();
    const heartbeat = () =>
      db.cronHeartbeat.findUniqueOrThrow({ where: { name: 'workers.heartbeat' } });
    const waitFor = async (check: (r: Awaited<ReturnType<typeof heartbeat>>) => boolean) => {
      for (let i = 0; i < 50; i++) {
        const row = await heartbeat();
        if (check(row)) return row;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('la tarea no se anotó');
    };
    await job.fireOnTick();
    await waitFor((r) => !!r.lastSuccessAt && r.lastSuccessAt >= since);

    // La tarea atrapa sus errores y solo los escribe en el log: se ve igual.
    const queue = app.get<Queue>(getQueueToken(QUEUE_BILLING));
    const client = await queue.client;
    jest.spyOn(client, 'set').mockRejectedValueOnce(new Error('Redis lleno'));
    await job.fireOnTick();
    const failed = await waitFor((r) => !!r.lastError);
    expect(failed.lastError).toContain('Redis lleno');
    await job.fireOnTick();
    await waitFor((r) => r.consecutiveFailures === 0);
  });

  it('una ejecución que tocaba con el proceso parado queda anotada y avisa', async () => {
    const name = `sysfix-perdida-${RUN}`;
    cronNames.push(name);
    const expected = new Date(Date.now() - 3 * HOUR);
    await db.cronHeartbeat.create({
      data: {
        name,
        process: 'api',
        processes: ['api'],
        expression: '0 3 * * *',
        nextRunAt: expected,
        lastRunAt: new Date(expected.getTime() - 24 * HOUR),
      },
    });
    const monitor = app.get(CronMonitorService) as unknown as {
      register: (n: string, j: never) => Promise<void>;
    };
    await monitor.register(name, fakeCron());
    const row = await db.cronHeartbeat.findUniqueOrThrow({ where: { name } });
    expect(row.missedAt?.getTime()).toBe(expected.getTime());
    const { problems } = await app.get(SystemWatchService).check();
    // Con otras perdidas a la vez, salen juntas en una sola frase.
    expect(
      problems.some((p) => p.includes(name) && /no se ejecutó|no llegaron a ejecutarse/.test(p)),
    ).toBe(true);
  });

  it('con el worker caído hay un solo aviso, no uno por cada tarea suya', async () => {
    const names = [`sysfix-w1-${RUN}`, `sysfix-w2-${RUN}`];
    cronNames.push(...names);
    for (const name of names) {
      await db.cronHeartbeat.create({
        data: {
          name,
          process: 'worker',
          processes: ['worker'],
          expression: '* * * * *',
          nextRunAt: new Date(Date.now() - 2 * HOUR),
        },
      });
    }
    await db.securityAlertState.deleteMany({ where: { kind: 'system' } });
    const client = await app.get<Queue>(getQueueToken(QUEUE_BILLING)).client;
    await client.del(WORKERS_HEARTBEAT_KEY);
    try {
      const { problems } = await app.get(SystemWatchService).check();
      expect(problems.some((p) => p.startsWith('El worker no da señales de vida.'))).toBe(true);
      expect(problems.some((p) => p.includes('tareas programadas esperando'))).toBe(true);
      expect(problems.some((p) => names.some((n) => p.includes(n)))).toBe(false);
    } finally {
      await client.set(WORKERS_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 180);
    }
  });

  it('Redis casi lleno se ve en la pantalla y avisa', async () => {
    jest
      .spyOn(inspector, 'memory')
      .mockResolvedValue({ usedBytes: 450 * 1048576, maxBytes: 512 * 1048576, pct: 88 });
    const health = await request(server()).get('/admin/system-health').set(auth).expect(200);
    const redis = health.body.services.find((s: { key: string }) => s.key === 'redis');
    expect(redis).toMatchObject({ status: 'up', warning: true });
    expect(redis.detail).toBe('Memoria: 450 de 512 MB (88 %)');
    await db.securityAlertState.deleteMany({ where: { kind: 'system' } });
    const { problems } = await app.get(SystemWatchService).check();
    expect(problems.some((p) => p.includes('88 % de su memoria'))).toBe(true);
  });

  it('si Redis no contesta, la lista de colas responde con un error en pocos segundos', async () => {
    jest
      .spyOn(inspector.byName('billing'), 'getJobCounts')
      .mockImplementation(() => new Promise(() => undefined));
    const started = Date.now();
    const res = await request(server()).get('/admin/queues').set(auth).expect(503);
    expect(res.body.code).toBe('redis_unavailable');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);

  it('dos personas a la vez: el segundo recibe un mensaje claro, no un 500', async () => {
    const queue = inspector.byName('reports');
    const job = failedJob('x1', HOUR, {
      retry: jest.fn().mockRejectedValue(new Error('Job is not in the failed state')),
    });
    jest.spyOn(queue, 'getJob').mockResolvedValue(job as unknown as Job);
    const res = await request(server())
      .post('/admin/queues/reports/jobs/x1/retry')
      .set(auth)
      .expect(409);
    expect(res.body.code).toBe('job_changed');
  });

  it('«Hoy» mira las mismas colas que «Sistema y colas»', () => {
    const today = (app.get(AdminTodayService) as unknown as { queues: Queue[] }).queues;
    expect(today.map((q) => q.name).sort()).toEqual(inspector.queues.map((q) => q.name).sort());
  });
});
