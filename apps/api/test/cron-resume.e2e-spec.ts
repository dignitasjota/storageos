import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaClient } from '@storageos/database';

import { claimDailyCronRun, firstOfMonth } from '../src/common/cron-claim';
import { CronMonitorService } from '../src/modules/cron-monitor/cron-monitor.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';

import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const DAY = firstOfMonth(new Date('2000-03-15T00:00:00Z'));

describe('Tareas diarias cortadas a mitad (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
  });

  afterEach(async () => {
    await db.cronRun.deleteMany({ where: { OR: [{ runOn: DAY }, { name: 'e2e.resume' }] } });
  });

  afterAll(async () => {
    await app.close();
    await db.$disconnect();
  });

  const row = (name: string, job: string, minutesAgo: number, finished = false) =>
    db.cronRun.create({
      data: {
        name,
        runOn: DAY,
        job,
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
        finishedAt: finished ? new Date() : null,
      },
    });
  const claim = (name: string) => claimDailyCronRun(app.get(PrismaAdminService), name, DAY);

  it('retoma solo lo cortado hace rato de las tareas que se pueden repetir', async () => {
    await row('payments.auto-retry', 'payments.auto-retry', 120);
    await row('rent-increases.apply', 'rent-increases.apply', 5);
    await row('sepa.automation', 'sepa.automation', 120, true);
    await row('tenant-monthly-digest.monthly', 'tenant-monthly-digest.monthly', 120);

    await expect(claim('payments.auto-retry')).resolves.toBe(true);
    await expect(claim('payments.auto-retry')).resolves.toBe(false);
    await expect(claim('rent-increases.apply')).resolves.toBe(false);
    await expect(claim('sepa.automation')).resolves.toBe(false);
    await expect(claim('tenant-monthly-digest.monthly')).resolves.toBe(false);
  });

  it('una ejecución que termina queda marcada y el repaso lanza las cortadas', async () => {
    const monitor = app.get(CronMonitorService);
    const job = app.get(SchedulerRegistry).getCronJob('payment-plans.daily');
    await monitor.track('payment-plans.daily', job, async () => {
      await claim('e2e.resume');
    });
    const done = await db.cronRun.findFirstOrThrow({ where: { name: 'e2e.resume' } });
    expect(done.job).toBe('payment-plans.daily');
    expect(done.finishedAt).not.toBeNull();

    const fire = jest.spyOn(job, 'fireOnTick').mockImplementation(async () => undefined);
    const now = new Date();
    now.setUTCHours(23, 0, 0, 0);
    await db.cronRun.create({
      data: {
        name: 'payment-plans.daily',
        runOn: DAY,
        job: 'payment-plans.daily',
        createdAt: new Date(now.getTime() - 2 * 3_600_000),
      },
    });
    await expect(monitor.resumeInterrupted(now)).resolves.toBeGreaterThanOrEqual(1);
    expect(fire).toHaveBeenCalled();
    fire.mockRestore();
  });
});
