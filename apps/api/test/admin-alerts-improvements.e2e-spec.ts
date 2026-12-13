import { getQueueToken } from '@nestjs/bullmq';
import { PrismaClient } from '@storageos/database';
import request from 'supertest';

import { AiDownWatchService } from '../src/modules/admin/ai-down-watch.service';
import { AlertHeldService } from '../src/modules/admin/alert-held.service';
import { alertSettingsRow } from '../src/modules/admin/alert-settings-row';
import { BusinessInstantWatchService } from '../src/modules/admin/business-instant-watch.service';
import { ChatAlertsService } from '../src/modules/admin/chat-alerts.service';
import { PlatformAlertsService } from '../src/modules/admin/platform-alerts.service';
import { SystemWatchService } from '../src/modules/admin/system-watch.service';
import { WeeklyDigestService } from '../src/modules/admin/weekly-digest.service';
import { AiProviderError } from '../src/modules/ai/ai-provider';
import { AiHealthRecorder } from '../src/modules/ai/monitored-ai-provider';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { PushService } from '../src/modules/push/push.service';
import { SuperAdminPushService } from '../src/modules/push/super-admin-push.service';
import { QUEUE_BILLING } from '../src/modules/queues/queue-names';
import { WORKERS_HEARTBEAT_KEY } from '../src/modules/queues/workers-heartbeat.cron';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridToday } from './helpers/madrid-date';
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
const ENDPOINT = `https://push.example.com/alerts-improvements-${Date.now()}`;
const TO = `alertas-${Date.now()}@storageos.local`;

describe('Alertas al admin: mejoras (e2e)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let chat: ChatAlertsService;
  let superAdmin: { id: string; email: string; password: string };
  let auth: Record<string, string>;
  let supportAuth: Record<string, string>;

  const http = () => request(app.getHttpServer());

  async function login(email: string, password: string) {
    const res = await http().post('/admin/auth/login').send({ email, password });
    return { Authorization: `Bearer ${res.body.accessToken as string}` };
  }

  beforeAll(async () => {
    await cleanupSuperAdmins();
    await cleanupTestTenants();
    db = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    app = await createTestApp();
    chat = app.get(ChatAlertsService);
    superAdmin = await seedSuperAdmin('alerts-plus');
    auth = await login(superAdmin.email, superAdmin.password);
    const support = await seedSuperAdmin('alerts-plus-support');
    await db.superAdmin.update({ where: { email: support.email }, data: { role: 'support' } });
    supportAuth = await login(support.email, support.password);
  });

  afterAll(async () => {
    await reset();
    await chat.updateSettings({ telegramBotToken: '', telegramChatId: '', slackWebhookUrl: '' });
    await db.superAdminPushSubscription.deleteMany({ where: { endpoint: ENDPOINT } });
    await app.close();
    await db.$disconnect();
    await cleanupSuperAdmins();
    await cleanupTestTenants();
  });

  async function reset() {
    const row = await alertSettingsRow(app.get(PrismaAdminService));
    await db.platformAlertSettings.update({
      where: { id: row.id },
      data: {
        enabled: false,
        alertEmail: TO,
        channelsOff: {},
        quietEnabled: false,
        reminderHours: null,
        resolvedNoticesEnabled: false,
        businessInstantEnabled: false,
        weeklyDigestEnabled: false,
        chatDailyEnabled: false,
        chatWeeklyEnabled: false,
        notifyPastDue: true,
        notifyTrialExpiring: true,
        trialExpiringDays: 5,
      },
    });
    await db.platformAlertIncident.deleteMany({});
    await db.platformAlertHeld.deleteMany({});
    await db.platformAlertSnapshot.deleteMany({});
    await db.platformAiHealth.deleteMany({});
    await db.platformChatRetry.deleteMany({});
    await db.securityAlertState.deleteMany({});
    await db.platformWhatsappAiSettings.updateMany({
      data: {
        enabled: false,
        failingSince: null,
        failureCount: 0,
        failureNotifiedAt: null,
        backupEnabled: false,
        backupModel: '',
        backupApiKeyEncrypted: null,
        backupLastOkAt: null,
        backupFailingSince: null,
        backupFailureCount: 0,
        backupFailureNotifiedAt: null,
      },
    });
  }

  beforeEach(async () => {
    jest.restoreAllMocks();
    await reset();
    chat.sentForTests.length = 0;
    delete chat.failForTests.telegram;
    delete chat.failForTests.slack;
  });

  const configureChat = () =>
    chat.updateSettings({
      telegramBotToken: TOKEN,
      telegramChatId: '-1001234567',
      slackWebhookUrl: SLACK,
    });

  const notices = (type: string, since: Date) =>
    db.superAdminNotification.findMany({ where: { type, createdAt: { gte: since } } });

  const mails = (since: Date) =>
    db.platformEmailLog.findMany({ where: { recipient: TO, createdAt: { gte: since } } });

  it('guardar los canales los prueba y dice cuál falla', async () => {
    chat.failForTests.slack = 'Slack respondió 404: no_service';
    const saved = await http()
      .put('/admin/chat-alerts')
      .set(auth)
      .send({ telegramBotToken: TOKEN, telegramChatId: '-1001234567', slackWebhookUrl: SLACK })
      .expect(200);
    expect(saved.body.check).toMatchObject({ telegram: 'sent', slack: 'failed' });
    expect(saved.body.check.slackError).toContain('no_service');
    // Cambiar solo una casilla no manda nada.
    const again = await http()
      .put('/admin/chat-alerts')
      .set(auth)
      .send({ telegramChatId: '-1001234567', dailyEnabled: true })
      .expect(200);
    expect(again.body.check).toBeNull();
  });

  it('«Probar todos»: un resultado por canal, estado a la vista y autor en el historial', async () => {
    await configureChat();
    await db.superAdminPushSubscription.deleteMany({});
    await db.superAdminPushSubscription.create({
      data: { superAdminId: superAdmin.id, endpoint: ENDPOINT, p256dh: 'p', auth: 'a' },
    });
    const push = app.get(PushService);
    jest.spyOn(push, 'getPublicKey').mockReturnValue('key');
    jest.spyOn(push, 'sendOne').mockResolvedValue('sent');
    chat.failForTests.telegram = 'Telegram respondió 401: Unauthorized';

    await http().post('/admin/platform-alerts/channels/test').set(supportAuth).expect(403);
    const res = await http().post('/admin/platform-alerts/channels/test').set(auth).expect(200);
    expect(
      Object.fromEntries(res.body.map((r: { channel: string; ok: boolean }) => [r.channel, r.ok])),
    ).toEqual({ email: true, telegram: false, slack: true, push: true });

    const status = await http().get('/admin/platform-alerts/channels').set(supportAuth).expect(200);
    const by = (key: string) => status.body.find((c: { key: string }) => c.key === key);
    expect(by(`email:${TO}`)).toMatchObject({ configured: true, failing: false });
    expect(by('telegram')).toMatchObject({ failing: true });
    expect(by('telegram').lastError).toContain('Unauthorized');
    expect(by('push').lastOkAt).not.toBeNull();

    const failed = await http()
      .get('/admin/platform-alerts/history?channel=telegram&failed=1&limit=1')
      .set(auth)
      .expect(200);
    expect(failed.body.items).toHaveLength(1);
    expect(failed.body.items[0]).toMatchObject({ kind: 'test', ok: false });
    expect(failed.body.items[0].authorName).toBeTruthy();
    const first = await http().get('/admin/platform-alerts/history?limit=2').set(auth).expect(200);
    const second = await http()
      .get(`/admin/platform-alerts/history?limit=2&cursor=${first.body.nextCursor as string}`)
      .set(auth)
      .expect(200);
    const ids = [...first.body.items, ...second.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('la tabla de canales y las horas de silencio: lo crítico sale, lo demás espera', async () => {
    await configureChat();
    const bad = await http()
      .put('/admin/platform-alerts/delivery')
      .set(auth)
      .send({ quietStart: '25:00' });
    expect(bad.status).toBe(400);
    await http()
      .put('/admin/platform-alerts/delivery')
      .set(supportAuth)
      .send({ quietEnabled: true })
      .expect(403);
    const saved = await http()
      .put('/admin/platform-alerts/delivery')
      .set(auth)
      .send({ channelsOff: { today: ['slack'], system: ['slack'] } })
      .expect(200);
    expect(saved.body.channelsOff).toEqual({ today: ['slack'] });

    chat.sentForTests.length = 0;
    expect(await chat.send('urgente', 'today')).toMatchObject({ telegram: 'sent', slack: 'off' });

    // Silencio todo el día (menos el último minuto).
    await db.platformAlertSettings.updateMany({
      data: { quietEnabled: true, quietStart: '00:00', quietEnd: '23:59', channelsOff: {} },
    });
    chat.sentForTests.length = 0;
    expect(await chat.send('puede esperar', 'ai_spend')).toMatchObject({
      sent: true,
      telegram: 'held',
      slack: 'held',
    });
    expect(await chat.send('no espera', 'system')).toMatchObject({ telegram: 'sent' });
    const since = new Date();
    const alerts = app.get(PlatformAlertsService);
    await alerts.emailAdmins({
      kind: 'ai_spend',
      subject: 'Retenido',
      html: '<p>x</p>',
      text: 'x',
    });
    expect(await mails(since)).toHaveLength(0);
    expect(await db.platformAlertHeld.count()).toBe(3);

    chat.sentForTests.length = 0;
    const held = app.get(AlertHeldService);
    expect((await held.release()).sent).toBe(0);
    expect((await held.release(new Date(Date.now() + 25 * 3_600_000))).sent).toBe(3);
    expect(chat.sentForTests.map((m) => m.text)).toEqual(['puede esperar', 'puede esperar']);
    expect((await mails(since)).map((m) => m.subject)).toEqual(['Retenido']);
    expect(await db.platformAlertHeld.count()).toBe(0);
  });

  it('en silencio el móvil solo suena con lo crítico y el resto sale después', async () => {
    await db.superAdminPushSubscription.deleteMany({});
    await db.superAdminPushSubscription.create({
      data: { superAdminId: superAdmin.id, endpoint: ENDPOINT, p256dh: 'p', auth: 'a' },
    });
    const push = app.get(PushService);
    jest.spyOn(push, 'getPublicKey').mockReturnValue('key');
    const sendOne = jest.spyOn(push, 'sendOne').mockResolvedValue('sent');
    await db.superAdminNotification.updateMany({
      where: { pushedAt: null },
      data: { pushedAt: new Date() },
    });
    await db.platformAlertSettings.updateMany({
      data: { quietEnabled: true, quietStart: '00:00', quietEnd: '23:59' },
    });
    await db.superAdminNotification.createMany({
      data: [
        { type: 'support_ticket', title: 'Ticket' },
        { type: 'system.attention', title: 'Worker parado' },
      ],
    });
    const sender = app.get(SuperAdminPushService);
    await sender.sendPending();
    expect(sendOne.mock.calls.map(([, p]) => p.title)).toEqual(['Worker parado']);

    sendOne.mockClear();
    await db.platformAlertSettings.updateMany({ data: { quietStart: '00:00', quietEnd: '00:00' } });
    await sender.sendPending();
    expect(sendOne.mock.calls.map(([, p]) => p.title)).toEqual(['Ticket']);
  });

  it('el Asistente IA caído avisa una vez por todos los canales, sale en «Hoy» y se resuelve', async () => {
    await configureChat();
    chat.sentForTests.length = 0;
    const recorder = new AiHealthRecorder(app.get(PrismaAdminService));
    const watch = app.get(AiDownWatchService);
    const since = new Date();

    // Dos fallos pasajeros no bastan.
    await recorder.failed(new AiProviderError('busy', { status: 529 }));
    await recorder.failed(new AiProviderError('busy', { status: 529 }));
    expect((await watch.check()).notified).toEqual([]);
    await recorder.failed(new AiProviderError('busy', { status: 529 }));
    expect((await watch.check()).notified).toEqual(['assistant']);
    expect((await watch.check()).notified).toEqual([]);
    expect(await notices('ai.assistant_failing', since)).toHaveLength(1);
    expect((await mails(since)).map((m) => m.subject)).toEqual([
      '[TrasterOS] El Asistente IA no responde',
    ]);
    expect(chat.sentForTests.filter((m) => m.channel === 'telegram')).toHaveLength(1);

    const today = await http().get('/admin/today?fresh=1').set(auth).expect(200);
    expect(today.body.aiDown).toMatchObject([{ key: 'assistant', href: '/admin/ai' }]);

    // Al día siguiente, recordatorio.
    await db.platformAlertIncident.updateMany({
      data: { lastNotifiedAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    expect((await watch.check()).notified).toEqual(['assistant']);

    await db.platformAlertSettings.updateMany({ data: { resolvedNoticesEnabled: true } });
    await recorder.succeeded();
    await watch.check();
    const resolved = await notices('alerts.resolved', since);
    expect(resolved.map((n) => n.title)).toContain('Resuelto: El Asistente IA no responde');
    expect(await db.platformAlertIncident.count()).toBe(0);
  });

  it('la IA de WhatsApp caída llega por correo y chat sin repetir la campana', async () => {
    await configureChat();
    chat.sentForTests.length = 0;
    const admin = app.get(PrismaAdminService);
    const data = {
      enabled: true,
      failingSince: new Date(Date.now() - 60_000),
      failureNotifiedAt: new Date(),
      failureCount: 1,
      lastError: 'La clave no es válida.',
    };
    if (await admin.platformWhatsappAiSettings.findFirst()) {
      await admin.platformWhatsappAiSettings.updateMany({ data });
    } else {
      await admin.platformWhatsappAiSettings.create({ data });
    }
    const since = new Date();
    expect((await app.get(AiDownWatchService).check()).notified).toEqual(['whatsapp']);
    expect(await notices('whatsapp_ai.failing', since)).toHaveLength(0);
    expect((await mails(since))[0]!.subject).toContain('La IA de WhatsApp no responde');
    expect(chat.sentForTests[0]!.text).toContain('La clave no es válida.');
  });

  it('con el respaldo contestando lo dice así, y vuelve a avisar si también cae', async () => {
    const admin = app.get(PrismaAdminService);
    const failingSince = new Date(Date.now() - 60_000);
    const data = {
      enabled: true,
      failingSince,
      failureNotifiedAt: new Date(),
      failureCount: 3,
      lastError: 'La clave no es válida.',
      backupEnabled: true,
      backupModel: 'modelo-respaldo',
      backupApiKeyEncrypted: 'cifrada',
      backupLastOkAt: new Date(),
    };
    if (await admin.platformWhatsappAiSettings.findFirst()) {
      await admin.platformWhatsappAiSettings.updateMany({ data });
    } else {
      await admin.platformWhatsappAiSettings.create({ data });
    }
    const watch = app.get(AiDownWatchService);
    let since = new Date();
    expect((await watch.check()).notified).toEqual(['whatsapp']);
    expect((await mails(since)).map((m) => m.subject)).toEqual([
      '[TrasterOS] La IA de WhatsApp falla, pero responde el respaldo',
    ]);
    const today = await http().get('/admin/today?fresh=1').set(auth).expect(200);
    expect(today.body.aiDown).toMatchObject([{ key: 'whatsapp', onBackup: true }]);
    expect((await watch.check()).notified).toEqual([]);

    await admin.platformWhatsappAiSettings.updateMany({
      data: { backupFailingSince: new Date(), backupFailureCount: 3 },
    });
    since = new Date();
    expect((await watch.check()).notified).toEqual(['whatsapp']);
    expect((await mails(since)).map((m) => m.subject)).toEqual([
      '[TrasterOS] La IA de WhatsApp no responde',
    ]);
    expect((await watch.check()).notified).toEqual([]);
  });

  it('el límite de un negocio obedece su fila de la tabla en el móvil', async () => {
    await db.superAdminPushSubscription.deleteMany({});
    await db.superAdminPushSubscription.create({
      data: { superAdminId: superAdmin.id, endpoint: ENDPOINT, p256dh: 'p', auth: 'a' },
    });
    const push = app.get(PushService);
    jest.spyOn(push, 'getPublicKey').mockReturnValue('key');
    const sendOne = jest.spyOn(push, 'sendOne').mockResolvedValue('sent');
    await db.superAdminNotification.updateMany({
      where: { pushedAt: null },
      data: { pushedAt: new Date() },
    });
    const sender = app.get(SuperAdminPushService);
    const notice = () =>
      db.superAdminNotification.create({
        data: { type: 'whatsapp_ai.tenant_limit', title: 'Un negocio al límite' },
      });

    await notice();
    await sender.sendPending();
    expect(sendOne).toHaveBeenCalledTimes(1);
    const history = await http()
      .get('/admin/platform-alerts/history?kind=ai_limits')
      .set(auth)
      .expect(200);
    expect(history.body.items[0]).toMatchObject({ channel: 'push', kind: 'ai_limits' });

    await http()
      .put('/admin/platform-alerts/delivery')
      .set(auth)
      .send({ channelsOff: { ai_limits: ['push'] } })
      .expect(200);
    sendOne.mockClear();
    await notice();
    await sender.sendPending();
    expect(sendOne).not.toHaveBeenCalled();
  });

  it('el worker que vuelve avisa de «resuelto» solo si se ha pedido', async () => {
    await db.platformAlertSettings.updateMany({ data: { resolvedNoticesEnabled: true } });
    const client = await app.get<Queue>(getQueueToken(QUEUE_BILLING)).client;
    const watch = app.get(SystemWatchService);
    const since = new Date();
    await client.del(WORKERS_HEARTBEAT_KEY);
    expect(
      (await watch.check()).problems.some((p) => p.startsWith('El worker no da señales de vida.')),
    ).toBe(true);
    await client.set(WORKERS_HEARTBEAT_KEY, new Date().toISOString(), 'EX', 60);
    await watch.check();
    const resolved = await notices('alerts.resolved', since);
    expect(resolved.map((n) => n.title)).toContain('Resuelto: El worker no da señales de vida');
    // Si vuelve a caerse, avisa sin esperar las 6 horas.
    await client.del(WORKERS_HEARTBEAT_KEY);
    expect(
      (await watch.check()).problems.some((p) => p.startsWith('El worker no da señales de vida.')),
    ).toBe(true);
  });

  it('el aviso diario marca lo nuevo y la deuda; el semanal compara con la semana anterior', async () => {
    const tenant = await registerVerifiedUser(app, 'alplus-trial');
    await db.tenant.update({
      where: { id: tenant.tenantId },
      data: { status: 'trial', trialEndsAt: new Date(Date.now() + 2 * 86_400_000) },
    });
    await db.platformAlertSettings.updateMany({
      data: { enabled: true, weeklyDigestEnabled: true },
    });
    await db.platformAlertSnapshot.create({
      data: {
        kind: 'daily_email',
        day: new Date(`${madridToday(-1)}T00:00:00Z`),
        data: { pastDue: [], trials: [], totalOwed: 0 },
      },
    });
    const since = new Date();
    expect((await app.get(PlatformAlertsService).evaluateAndNotify()).sent).toBe(true);
    const daily = (await mails(since))[0]!;
    expect(daily.bodyHtml).toContain('Desde el aviso del');
    expect(daily.bodyHtml).toContain('Nuevo:');

    await db.platformAlertSnapshot.create({
      data: {
        kind: 'weekly',
        day: new Date(`${madridToday(-7)}T00:00:00Z`),
        data: { mrr: 0, paying: 0, pastDue: 0, readOnly: 0, trials: 0, tickets: 0 },
      },
    });
    const later = new Date();
    expect((await app.get(WeeklyDigestService).sendWeeklyDigest()).sent).toBe(true);
    const weekly = (await mails(later))[0]!;
    expect(weekly.bodyHtml).toContain('Últimos 7 días');
    expect(weekly.bodyHtml).toMatch(/\(\+\d+\)/);
    expect(weekly.bodyHtml).toContain('/admin/trials');
  });

  it('negocio al momento: apagado por defecto; encendido, un contracargo avisa una vez', async () => {
    const tenant = await registerVerifiedUser(app, 'alplus-disp');
    const watch = app.get(BusinessInstantWatchService);
    expect((await watch.check()).lines).toEqual([]);
    await http()
      .put('/admin/platform-alerts/delivery')
      .set(auth)
      .send({ businessInstant: true })
      .expect(200);
    await db.tenantSubscriptionPayment.create({
      data: {
        tenantId: tenant.tenantId,
        provider: 'stripe',
        status: 'paid',
        amount: 79,
        paidAt: new Date(),
        disputedAt: new Date(),
      },
    });
    const since = new Date();
    const first = await watch.check();
    expect(first.lines.some((l) => l.startsWith('Contracargo de'))).toBe(true);
    expect((await watch.check()).lines.some((l) => l.startsWith('Contracargo'))).toBe(false);
    expect((await mails(since)).length).toBe(1);
  });
});
