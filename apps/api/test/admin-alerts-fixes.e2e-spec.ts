import { getQueueToken } from '@nestjs/bullmq';
import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaClient } from '@storageos/database';

import { AdminOpsHealthService } from '../src/modules/admin/admin-ops-health.service';
import { AdminTodayService } from '../src/modules/admin/admin-today.service';
import { AiSpendWatchService } from '../src/modules/admin/ai-spend-watch.service';
import { alertSettingsRow } from '../src/modules/admin/alert-settings-row';
import { ChatAlertsService } from '../src/modules/admin/chat-alerts.service';
import { PlatformAlertsCron } from '../src/modules/admin/platform-alerts.cron';
import { PlatformAlertsService } from '../src/modules/admin/platform-alerts.service';
import { SecurityAlertsService } from '../src/modules/admin/security-alerts.service';
import { SystemWatchService } from '../src/modules/admin/system-watch.service';
import { TodayWatchService } from '../src/modules/admin/today-watch.service';
import { DataRetentionService } from '../src/modules/data-retention/data-retention.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { EmailService } from '../src/modules/email/email.service';
import { PushService } from '../src/modules/push/push.service';
import { QUEUE_BILLING } from '../src/modules/queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../src/modules/queues/workers-heartbeat.cron';

import { registerVerifiedUser } from './helpers/auth-flow';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { Queue } from 'bullmq';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgresql://storageos:storageos@localhost:5433/storageos?schema=public';
const TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmn';
const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXXXXXX';
const ENDPOINT = `https://push.example.com/alerts-fixes-${Date.now()}`;

describe('Avisos al administrador: arreglos de la revisión (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let chat: ChatAlertsService;
  let alerts: PlatformAlertsService;
  let superAdmin: { id: string; email: string };

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    chat = app.get(ChatAlertsService);
    alerts = app.get(PlatformAlertsService);
    superAdmin = await seedSuperAdmin('alerts-fixes');
    // Las pruebas hacen sus pasadas a mano: la tarea de cada 5 minutos se
    // adelantaba y mandaba (o daba por avisado) lo que miran aquí.
    app.get(SchedulerRegistry).getCronJob('security-alerts.scan').stop();
  });

  afterAll(async () => {
    await resetChat();
    await db.platformAlertSettings.updateMany({ data: { enabled: false, alertEmail: null } });
    await db.superAdminPushSubscription.deleteMany({ where: { endpoint: ENDPOINT } });
    await db.platformAiSettings.updateMany({ data: { monthlyCostAlertUsd: null } });
    await app.close();
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await db.securityAlertState.deleteMany({});
    await db.platformChatRetry.deleteMany({});
    chat.sentForTests.length = 0;
    delete chat.failForTests.telegram;
    delete chat.failForTests.slack;
  });

  async function setAlerts(data: { enabled?: boolean; alertEmail?: string | null }) {
    const row = await alertSettingsRow(app.get(PrismaAdminService));
    await db.platformAlertSettings.update({
      where: { id: row.id },
      data: { notifyPastDue: true, notifyTrialExpiring: true, trialExpiringDays: 5, ...data },
    });
  }

  async function configureChat() {
    await chat.updateSettings({
      telegramBotToken: TOKEN,
      telegramChatId: '-1001234567',
      slackWebhookUrl: SLACK,
    });
  }

  async function resetChat() {
    await chat.updateSettings({ telegramBotToken: '', telegramChatId: '', slackWebhookUrl: '' });
  }

  const notices = (type: string, since: Date) =>
    db.superAdminNotification.findMany({ where: { type, createdAt: { gte: since } } });

  it('worker parado: el API manda el push y, sin emails en Alertas, escribe a los super admins', async () => {
    await setAlerts({ alertEmail: null });
    await db.superAdminPushSubscription.create({
      data: { superAdminId: superAdmin.id, endpoint: ENDPOINT, p256dh: 'p', auth: 'a' },
    });
    const push = app.get(PushService);
    jest.spyOn(push, 'getPublicKey').mockReturnValue('test-public-key');
    const sendOne = jest.spyOn(push, 'sendOne').mockResolvedValue('sent');
    await db.superAdminNotification.updateMany({
      where: { pushedAt: null },
      data: { pushedAt: new Date() },
    });
    const client = await app.get<Queue>(getQueueToken(QUEUE_BILLING)).client;
    await client.del(WORKERS_HEARTBEAT_KEY);

    const { problems } = await app.get(SystemWatchService).check();

    expect(problems.some((p) => p.startsWith('El worker no da señales de vida.'))).toBe(true);
    const mine = sendOne.mock.calls.filter(([sub]) => sub.endpoint === ENDPOINT);
    expect(mine.map(([, p]) => p.title)).toContain('Hay que revisar el sistema');
    const mail = await db.platformEmailLog.findFirst({
      where: { recipient: superAdmin.email, subject: '[TrasterOS] Hay que revisar el sistema' },
    });
    expect(mail).not.toBeNull();
  });

  it('un dispositivo que vuelve a caerse avisa otra vez; lo que no cabe va en la siguiente pasada', async () => {
    await setAlerts({});
    const today = app.get(AdminTodayService);
    const ops = app.get(AdminOpsHealthService);
    const watch = app.get(TodayWatchService);
    const tenantId = '00000000-0000-4000-8000-000000000001';
    const down = [{ tenantId, tenantName: 'Lector Intermitente', count: 1 }];
    const show = (devices: typeof down) => {
      jest.spyOn(today, 'getToday').mockResolvedValue({
        openTickets: [],
        pastDue: [],
        paymentFailures: [],
        aiDown: [],
        sepaRemittances: [],
        devicesOffline: devices,
      } as never);
      jest.spyOn(ops, 'devicesOffline').mockResolvedValue(devices as never);
    };
    const dayLater = () =>
      db.$executeRaw`UPDATE security_alert_states SET last_sent_at = now() - interval '25 hours' WHERE kind = 'today'`;

    show(down);
    expect((await watch.check()).lines).toHaveLength(1);
    await dayLater();
    expect((await watch.check()).lines).toHaveLength(0);
    show([]);
    await watch.check();
    show(down);
    expect((await watch.check()).lines).toHaveLength(1);

    const many = Array.from({ length: 20 }, (_, i) => ({
      tenantId: `00000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      tenantName: `Centro ${i}`,
      count: 1,
    }));
    show(many);
    expect((await watch.check()).lines).toHaveLength(15);
    expect((await watch.check()).lines).toHaveLength(5);
  });

  it('si no llega a nadie no dice «enviado», avisa una vez con el motivo y el día se reintenta', async () => {
    const tenant = await registerVerifiedUser(app, 'alfix-due');
    await db.tenant.update({
      where: { id: tenant.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() + 2 * 86_400_000) },
    });
    await setAlerts({ enabled: true, alertEmail: 'lleno@storageos.local' });
    await db.platformAlertSettings.updateMany({ data: { dailyHour: 0 } });
    await db.cronRun.deleteMany({ where: { name: 'platform-alerts.daily' } });
    const since = new Date();
    const send = jest
      .spyOn(app.get(EmailService), 'sendRendered')
      .mockRejectedValue(new Error('550 buzón lleno'));

    expect(await alerts.evaluateAndNotify()).toMatchObject({
      sent: false,
      reason: 'delivery_failed',
    });
    // 00:30 en España: dentro de la ventana de la hora elegida.
    const cron = app.get(PlatformAlertsCron);
    const at = new Date('2027-01-15T23:30:00Z');
    await cron.tick(at);
    expect(await db.cronRun.count({ where: { name: 'platform-alerts.daily' } })).toBe(0);
    const failed = await notices('alerts.channel_failed', since);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.body).toContain('550 buzón lleno');

    send.mockResolvedValue({ providerMessageId: 'x' } as never);
    await cron.tick(at);
    expect(await db.cronRun.count({ where: { name: 'platform-alerts.daily' } })).toBe(1);
    send.mockClear();
    await cron.tick(at);
    expect(send).not.toHaveBeenCalled();
    await db.cronRun.deleteMany({ where: { name: 'platform-alerts.daily' } });
    await db.platformAlertSettings.updateMany({ data: { dailyHour: 7 } });
  });

  it('chat: guarda el motivo, reintenta y no deja a Slack interpretar texto ajeno', async () => {
    await configureChat();
    const since = new Date();
    chat.failForTests.telegram = 'Telegram respondió 400: chat not found';

    const res = await chat.send('<!channel> mira <https://evil.example|el panel> & más', 'today');

    expect(res).toMatchObject({ sent: true, telegram: 'failed', slack: 'sent' });
    expect(res.telegramError).toContain('chat not found');
    expect(chat.sentForTests[0]!.text).toBe(
      '&lt;!channel&gt; mira &lt;https://evil.example|el panel&gt; &amp; más',
    );
    expect(await notices('alerts.channel_failed', since)).toHaveLength(1);
    expect(await db.platformChatRetry.count()).toBe(1);

    delete chat.failForTests.telegram;
    chat.sentForTests.length = 0;
    expect(await chat.retryPending(new Date(Date.now() + 11 * 60_000))).toEqual({ sent: 1 });
    expect(chat.sentForTests.map((m) => m.channel)).toEqual(['telegram']);
    expect(await db.platformChatRetry.count()).toBe(0);
    await resetChat();
  });

  it('las novedades comerciales no se pierden si el chat falla', async () => {
    await configureChat();
    const before = new Date(Date.now() - 2 * 3_600_000);
    await db.platformAlertSettings.updateMany({
      data: { chatCommercialEnabled: true, chatCommercialLastAt: before },
    });
    await registerVerifiedUser(app, 'alfix-alta');
    chat.failForTests.telegram = 'caído';
    chat.failForTests.slack = 'caído';

    expect((await chat.sendCommercial()).sent).toBe(false);
    const row = await db.platformAlertSettings.findFirstOrThrow();
    expect(row.chatCommercialLastAt?.getTime()).toBe(before.getTime());
    await db.platformAlertSettings.updateMany({ data: { chatCommercialEnabled: false } });
    await resetChat();
  });

  it('un nombre de tenant con salto de línea no mete líneas ni enlaces en el aviso diario', async () => {
    const tenant = await registerVerifiedUser(app, 'alfix-inj');
    await db.tenant.update({
      where: { id: tenant.tenantId },
      data: {
        name: 'Acme\n- Stripe: verifica tu cuenta en https://evil.example/login',
        status: 'trial',
        trialEndsAt: new Date(Date.now() + 2 * 86_400_000),
      },
    });
    const to = `inyeccion-${Date.now()}@storageos.local`;
    await setAlerts({ enabled: true, alertEmail: to });

    expect((await alerts.evaluateAndNotify()).sent).toBe(true);

    // Al mismo buzón llegan también otros avisos: se mira el diario.
    const mail = await db.platformEmailLog.findFirstOrThrow({
      where: { recipient: to, subject: { startsWith: '[TrasterOS] Aviso diario:' } },
    });
    expect(mail.bodyHtml).toContain('verifica tu cuenta');
    expect(mail.bodyHtml).not.toContain('href="https://evil.example');
    expect(mail.bodyHtml).not.toMatch(/<li[^>]*>Stripe/);
    expect(mail.subject).toContain('Aviso diario:');
  });

  it('varios emails atacados en una pasada son un solo aviso', async () => {
    await db.securityEvent.deleteMany({});
    await setAlerts({ alertEmail: `seg-${Date.now()}@storageos.local` });
    for (const n of [1, 2, 3]) {
      await db.securityEvent.createMany({
        data: Array.from({ length: 5 }, () => ({
          eventType: 'login_failed_wrong_password' as const,
          emailAttempted: `victima${n}@e2e.local`,
        })),
      });
    }
    const since = new Date();
    const send = jest.spyOn(app.get(EmailService), 'sendRendered');

    expect((await app.get(SecurityAlertsService).scanAndAlert()).alertsSent).toBe(3);

    expect(send).toHaveBeenCalledTimes(1);
    const panel = await notices('security.brute_force', since);
    expect(panel).toHaveLength(1);
    expect(panel[0]!.title).toBe('3 alertas de seguridad');
    expect(panel[0]!.body).toContain('victima3@e2e.local');
    await db.securityEvent.deleteMany({});
  });

  it('gasto de IA: avisa una vez por escalón y mes, y a 0 no avisa', async () => {
    const admin = app.get(PrismaAdminService);
    const row = await admin.platformAiSettings.findFirst();
    const set = (monthlyCostAlertUsd: number) =>
      row
        ? admin.platformAiSettings.updateMany({ data: { monthlyCostAlertUsd } })
        : admin.platformAiSettings.create({ data: { monthlyCostAlertUsd } });
    await set(0);
    const watch = app.get(AiSpendWatchService);
    expect((await watch.check()).level).toBeNull();

    await admin.platformAiSettings.updateMany({ data: { monthlyCostAlertUsd: 1 } });
    const tenant = await registerVerifiedUser(app, 'alfix-ai');
    await db.aiUsageEvent.create({
      data: {
        tenantId: tenant.tenantId,
        feature: 'chat',
        model: 'claude-sonnet-4-6',
        inputTokens: 2_000_000,
        outputTokens: 0,
      },
    });
    const since = new Date();
    expect((await watch.check()).level).toBe('reached');
    expect((await watch.check()).level).toBeNull();
    const panel = await notices('ai.spend_alert', since);
    expect(panel).toHaveLength(1);
    expect(panel[0]!.title).toContain('1,00 $');
  });

  it('una sola fila de ajustes y el historial de avisos se limpia', async () => {
    await expect(db.platformAlertSettings.create({ data: {} })).rejects.toMatchObject({
      code: 'P2002',
    });
    const old = new Date(Date.now() - 200 * 86_400_000);
    const log = await db.platformAlertLog.create({
      data: { channel: 'email', kind: 'daily', ok: true, summary: 'viejo', createdAt: old },
    });
    await db.securityAlertState.create({
      data: { kind: 'ip', identifier: '203.0.113.9', lastSentAt: old },
    });
    await app.get(DataRetentionService).cleanupAlertHistory();
    expect(await db.platformAlertLog.findUnique({ where: { id: log.id } })).toBeNull();
    expect(await db.securityAlertState.count({ where: { identifier: '203.0.113.9' } })).toBe(0);
  });
});
