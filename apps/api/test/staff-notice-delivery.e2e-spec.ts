import request from 'supertest';

import { CryptoService } from '../src/common/crypto/crypto.service';
import { TELEGRAM_WEBHOOK_AAD } from '../src/common/crypto/telegram-webhook-secret';
import { DailySummaryService } from '../src/modules/dashboard/daily-summary.service';
import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { NoticeDigestService } from '../src/modules/notifications/notice-digest.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { TelegramClient } from '../src/modules/telegram/telegram.client';

import { registerVerifiedUser } from './helpers/auth-flow';
import { madridDate, madridToday } from './helpers/madrid-date';
import { scopedUser } from './helpers/scoped-user';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { MyNoticePrefsDto, StaffPushDeviceDto } from '@storageos/shared';

describe('Silencio, agrupado, pruebas y /hoy (e2e)', () => {
  let app: INestApplication;
  let client: TelegramClient;
  let db: PrismaAdminService;

  beforeAll(async () => {
    await cleanupTestTenants();
    app = await createTestApp();
    client = app.get(TelegramClient);
    db = app.get(PrismaAdminService);
  });

  afterAll(async () => {
    await db.platformTelegramSettings.deleteMany();
    await app.close();
    await cleanupTestTenants();
    await cleanupSuperAdmins();
  });

  const http = () => request(app.getHttpServer());
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const randomChat = () => 100_000 + Math.floor(Math.random() * 1_000_000_000);

  /** Textos recibidos por un chat que contienen `needle`, esperando al menos uno. */
  async function received(chat: number, needle: string, wait = true): Promise<string[]> {
    const find = () =>
      client.sentForTests.filter((m) => m.chatId === String(chat) && m.text.includes(needle));
    for (let i = 0; wait && i < 50 && find().length === 0; i++) await pause(100);
    await pause(400);
    return find().map((m) => m.text);
  }

  async function botMessage(text: string, chat: { id: number; type: string; title?: string }) {
    const row = await db.platformTelegramSettings.findFirstOrThrow();
    const secret = app.get(CryptoService).decryptString(row.webhookSecret!, TELEGRAM_WEBHOOK_AAD);
    await http()
      .post('/webhooks/telegram')
      .set('x-telegram-bot-api-secret-token', secret)
      .send({ message: { text, chat: { ...chat, first_name: 'Ana' }, from: { id: 1 } } })
      .expect(200);
  }

  async function connectedOwner(tag: string) {
    const sa = await seedSuperAdmin(tag);
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password })
      .expect(200);
    await http()
      .put('/admin/telegram')
      .set({ Authorization: `Bearer ${login.body.accessToken as string}` })
      .send({ botToken: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
      .expect(200);
    const owner = await registerVerifiedUser(app, tag);
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'pro');
    await http().put('/settings/telegram').set(auth).send({ enabled: true }).expect(200);
    const link = await http().post('/me/telegram/link').set(auth).expect(200);
    const chat = randomChat();
    await botMessage(`/start ${(link.body.url as string).split('=')[1]}`, {
      id: chat,
      type: 'private',
    });
    return { owner, auth, chat };
  }

  it('los cobros de Redsys sin colocar llegan al propietario; el resto de facturación, no', async () => {
    const { owner, auth, chat } = await connectedOwner('nplaced');
    const manager = await scopedUser(app, owner, { role: 'manager', facilityIds: [], tag: 'npm' });
    const managerId = (await http().get('/auth/me').set(manager).expect(200)).body.user
      .id as string;
    const managerChat = randomChat();
    await db.telegramChat.create({
      data: { tenantId: owner.tenantId, userId: managerId, chatId: String(managerChat) },
    });
    const notices = app.get(NotificationsService);
    const send = (type: string, title: string) => notices.create(owner.tenantId, { type, title });

    await send('payment.overpaid', 'Otro de facturación');
    await send('redsys.notice_mismatch', 'No coincide Uno');
    await send('redsys.overpayment_needs_review', 'Sin aplicar Uno');
    expect(await received(chat, 'No coincide Uno')).toHaveLength(1);
    expect(await received(chat, 'Sin aplicar Uno')).toHaveLength(1);
    expect(await received(chat, 'Otro de facturación', false)).toHaveLength(0);
    expect(await received(managerChat, 'Uno', false)).toHaveLength(0);

    const channels = async (as: Record<string, string>, key: string) => {
      const res = await http().get('/me/notification-prefs').set(as).expect(200);
      const group = (res.body as MyNoticePrefsDto).groups.find((g) => g.key === key);
      return { push: group?.push, telegram: group?.telegram };
    };
    const on = { push: true, telegram: true };
    const off = { push: false, telegram: false };
    expect(await channels(auth, 'unplaced_payments')).toEqual(on);
    expect(await channels(auth, 'billing')).toEqual(off);
    expect(await channels(manager, 'unplaced_payments')).toEqual(off);

    // Quien ya apagó «Problemas de facturación» sigue sin recibirlos.
    const patch = (telegram: Record<string, boolean>) =>
      http().patch('/me/notification-prefs').set(auth).send({ telegram }).expect(200);
    await patch({ billing: false });
    await send('redsys.notice_mismatch', 'No coincide Dos');
    await pause(500);
    expect(await received(chat, 'No coincide Dos', false)).toHaveLength(0);
    // Hasta que elige en el grupo nuevo.
    await patch({ unplaced_payments: true });
    await send('redsys.notice_mismatch', 'No coincide Tres');
    expect(await received(chat, 'No coincide Tres')).toHaveLength(1);
  }, 60_000);

  it('agrupa las tandas y respeta las horas de silencio', async () => {
    const { owner, auth, chat } = await connectedOwner('ndlv');
    const notices = app.get(NotificationsService);
    const digest = app.get(NoticeDigestService);
    const send = (title: string, type = 'lead.created') =>
      notices.create(owner.tenantId, { type, title });

    const before = await http().get('/me/notification-prefs').set(auth).expect(200);
    expect((before.body as MyNoticePrefsDto).delivery).toMatchObject({
      grouping: false,
      quiet: { enabled: false },
    });
    // Sin tocar nada, cada aviso llega suelto.
    await send('Suelto Uno');
    await send('Suelto Dos');
    expect(await received(chat, 'Suelto Dos')).toHaveLength(1);
    expect(await received(chat, 'Suelto Uno')).toHaveLength(1);

    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ delivery: { grouping: true } })
      .expect(200);
    await send('Tanda Primero');
    expect(await received(chat, 'Tanda Primero')).toHaveLength(1);
    await send('Tanda Segundo');
    await send('Tanda Tercero', 'lead.reply');
    expect(await received(chat, 'Tanda Segundo', false)).toHaveLength(0);
    await digest.flush(new Date(Date.now() + 11 * 60_000));
    const summary = await received(chat, '2 avisos nuevos');
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain('Tanda Segundo');
    expect(summary[0]).toContain('Tanda Tercero');

    // Silencio desde hace una hora hasta dentro de una hora (hora de Madrid).
    const clock = (offsetMs: number) =>
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Madrid',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(Date.now() + offsetMs));
    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({
        delivery: {
          grouping: false,
          quiet: { enabled: true, from: clock(-3_600_000), to: clock(3_600_000) },
        },
      })
      .expect(200);
    await send('Dormido Uno');
    // Una alarma no espera.
    await send('Alarma Ya', 'camera.alarm');
    expect(await received(chat, 'Alarma Ya')).toHaveLength(1);
    await digest.flush();
    expect(await received(chat, 'Dormido Uno', false)).toHaveLength(0);
    await digest.flush(new Date(Date.now() + 2 * 3_600_000));
    expect(await received(chat, 'Dormido Uno')).toHaveLength(1);

    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ delivery: { quiet: { enabled: true, from: '08:00', to: '08:00' } } })
      .expect(400);
  });

  it('prueba de Telegram, chat visible, aviso al conectar, /hoy y resumen diario', async () => {
    const { owner, auth, chat } = await connectedOwner('nhoy');
    const me = await http().get('/me/telegram').set(auth).expect(200);
    expect(me.body).toMatchObject({ linked: true, chat: { name: 'Ana' } });
    expect(
      await db.notification.count({
        where: { tenantId: owner.tenantId, type: 'telegram.connected', userId: owner.userId },
      }),
    ).toBe(1);

    await http().post('/me/telegram/test').set(auth).expect(204);
    expect(await received(chat, 'Prueba de TrasterOS')).toHaveLength(1);

    await http()
      .post('/tasks')
      .set(auth)
      .send({ title: 'Cambiar una bombilla', type: 'maintenance', dueDate: madridToday() })
      .expect(201);
    await botMessage('/hoy', { id: chat, type: 'private' });
    const today = await received(chat, 'Hoy en ');
    expect(today).toHaveLength(1);
    expect(today[0]).toContain('Tareas para hoy o atrasadas: 1');

    const stranger = randomChat();
    await botMessage('/hoy', { id: stranger, type: 'private' });
    expect(await received(stranger, 'no está conectado')).toHaveLength(1);

    // El grupo solo cuenta lo de los avisos que tiene marcados.
    const link = await http().post('/settings/telegram/group-link').set(auth).expect(200);
    const group = -randomChat();
    await botMessage(`/start ${(link.body.url as string).split('=')[1]}`, {
      id: group,
      type: 'supergroup',
      title: 'Equipo',
    });
    await http()
      .patch('/settings/telegram/group')
      .set(auth)
      .send({ telegram: { tasks: false } })
      .expect(200);
    await botMessage('/hoy', { id: group, type: 'supergroup' });
    const inGroup = await received(group, 'Hoy en ');
    expect(inGroup).toHaveLength(1);
    expect(inGroup[0]).not.toContain('Tareas para hoy');

    // Resumen del día por Telegram, solo si se pide.
    await http()
      .put('/dashboard/me/daily-summary')
      .set(auth)
      .send({ hour: 8, facilityIds: [], push: false, telegram: true })
      .expect(200);
    client.sentForTests.length = 0;
    await app
      .get(DailySummaryService)
      .sendForTenant(owner.tenantId, undefined, { hour: 8, day: new Date(madridDate(0)) });
    const daily = await received(chat, 'Tareas para hoy o atrasadas');
    expect(daily).toHaveLength(1);

    // Quien no lo ha conectado no puede probarlo.
    const manager = await scopedUser(app, owner, { role: 'manager', facilityIds: [], tag: 'nhoy' });
    const res = await http().post('/me/telegram/test').set(manager).expect(409);
    expect(res.body.code).toBe('telegram_not_linked');
  });

  it('cada usuario ve y quita sus dispositivos', async () => {
    const owner = await registerVerifiedUser(app, 'ndev');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    const subscribe = (n: number, ua: string) =>
      http()
        .post('/me/push/subscribe')
        .set(auth)
        .set('User-Agent', ua)
        .send({
          endpoint: `https://push.example.com/ndev-${n}-${owner.tenantId}`,
          keys: { p256dh: 'p', auth: 'a' },
        })
        .expect(204);
    await subscribe(1, 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36');
    await subscribe(2, 'Mozilla/5.0 (iPhone) Version/18.0 Safari/604.1');
    const current = `https://push.example.com/ndev-2-${owner.tenantId}`;
    const list = await http()
      .get(`/me/push/devices?endpoint=${encodeURIComponent(current)}`)
      .set(auth)
      .expect(200);
    const devices = list.body as StaffPushDeviceDto[];
    expect(devices.map((d) => [d.label, d.current])).toEqual([
      ['Safari en iPhone', true],
      ['Chrome en Windows', false],
    ]);

    const manager = await scopedUser(app, owner, { role: 'manager', facilityIds: [], tag: 'ndev' });
    await http().delete(`/me/push/devices/${devices[1]!.id}`).set(manager).expect(404);
    await http().delete(`/me/push/devices/${devices[1]!.id}`).set(auth).expect(204);
    expect((await http().get('/me/push/devices').set(auth)).body).toHaveLength(1);

    // En las pruebas no hay claves VAPID.
    const test = await http().post('/me/push/test').set(auth).expect(409);
    expect(test.body.code).toBe('push_not_configured');
  });
});
