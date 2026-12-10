import request from 'supertest';

import { PrismaAdminService } from '../src/modules/database/prisma-admin.service';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { TelegramClient } from '../src/modules/telegram/telegram.client';

import { registerVerifiedUser } from './helpers/auth-flow';
import { scopedUser } from './helpers/scoped-user';
import { cleanupSuperAdmins, seedSuperAdmin } from './helpers/super-admin';
import { cleanupTestTenants, setTenantPlan } from './helpers/tenant-fixtures';
import { createTestApp } from './helpers/test-app.factory';

import type { INestApplication } from '@nestjs/common';
import type { TenantTelegramDto } from '@storageos/shared';

describe('Avisos por Telegram (e2e)', () => {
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

  /** Mensajes cuyo texto contiene `needle`, esperando a que lleguen `count`. */
  async function received(needle: string, count: number): Promise<string[]> {
    for (let i = 0; i < 50; i++) {
      if (client.sentForTests.filter((m) => m.text.includes(needle)).length >= count) break;
      await pause(100);
    }
    // Margen para que, si sobra alguno, aparezca.
    await pause(300);
    return client.sentForTests.filter((m) => m.text.includes(needle)).map((m) => m.chatId);
  }

  async function botMessage(text: string, chat: { id: number; type: string; title?: string }) {
    const row = await db.platformTelegramSettings.findFirstOrThrow();
    await http()
      .post('/webhooks/telegram')
      .set('x-telegram-bot-api-secret-token', row.webhookSecret!)
      .send({ message: { text, chat: { ...chat, first_name: 'Ana' } } })
      .expect(200);
  }

  const tokenOf = (url: string) => url.split('=')[1]!;

  it('conectar, recibir, elegir y desconectar', async () => {
    const sa = await seedSuperAdmin('tg');
    const login = await http()
      .post('/admin/auth/login')
      .send({ email: sa.email, password: sa.password })
      .expect(200);
    const adminAuth = { Authorization: `Bearer ${login.body.accessToken as string}` };
    await http()
      .put('/admin/telegram')
      .set(adminAuth)
      .send({ botToken: '123456789:invalido-xxxxxxxxxxxxxxxxxxxxxxxx' })
      .expect(400);
    const bot = await http()
      .put('/admin/telegram')
      .set(adminAuth)
      .send({ botToken: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
      .expect(200);
    expect(bot.body).toMatchObject({ configured: true, botUsername: 'trasteros_test_bot' });
    expect(JSON.stringify(bot.body)).not.toContain('AAAAAAAA');

    const owner = await registerVerifiedUser(app, 'tg-owner');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'starter');
    // Starter no lo incluye.
    await http().put('/settings/telegram').set(auth).send({ enabled: true }).expect(409);
    await setTenantPlan(owner.slug, 'pro');

    // Apagado de inicio: nadie puede conectarse.
    await http().post('/me/telegram/link').set(auth).expect(409);
    await http().put('/settings/telegram').set(auth).send({ enabled: true }).expect(200);

    const mine = await http().post('/me/telegram/link').set(auth).expect(200);
    expect(mine.body.url).toContain('https://t.me/trasteros_test_bot?start=');
    await http()
      .post('/webhooks/telegram')
      .set('x-telegram-bot-api-secret-token', 'otro')
      .send({ message: { text: '/stop', chat: { id: 1, type: 'private' } } })
      .expect(403);
    await botMessage(`/start ${tokenOf(mine.body.url)}`, { id: 111, type: 'private' });
    expect((await http().get('/me/telegram').set(auth)).body).toEqual({
      available: true,
      linked: true,
    });

    // El código vale una sola vez.
    await botMessage(`/start ${tokenOf(mine.body.url)}`, { id: 999, type: 'private' });
    expect(await db.telegramChat.count({ where: { chatId: '999' } })).toBe(0);

    const groupLink = await http().post('/settings/telegram/group-link').set(auth).expect(200);
    expect(groupLink.body.url).toContain('?startgroup=');
    await botMessage(`/start@trasteros_test_bot ${tokenOf(groupLink.body.url)}`, {
      id: -222,
      type: 'supergroup',
      title: 'Equipo',
    });
    const settings = await http().get('/settings/telegram').set(auth).expect(200);
    expect((settings.body as TenantTelegramDto).group?.title).toBe('Equipo');

    const notices = app.get(NotificationsService);
    await notices.create(owner.tenantId, {
      type: 'lead.created',
      title: 'Nuevo lead: Pepe Uno',
      link: '/leads',
    });
    expect((await received('Pepe Uno', 2)).sort()).toEqual(['-222', '111']);

    // Un aviso personal no va al grupo.
    await notices.create(owner.tenantId, {
      type: 'task.assigned',
      title: 'Tarea para ti: Pepe Dos',
      userId: owner.userId,
    });
    expect(await received('Pepe Dos', 1)).toEqual(['111']);

    // Un aviso copiado a varias personas llega una sola vez al grupo.
    await scopedUser(app, owner, { role: 'manager', facilityIds: [], tag: 'tg' });
    await notices.createForPermission(owner.tenantId, 'communications:read', {
      type: 'web_chat.handoff',
      title: 'Visitante Pepe Tres',
    });
    expect((await received('Pepe Tres', 2)).sort()).toEqual(['-222', '111']);

    // Cada uno elige los suyos, y el grupo aparte.
    await http()
      .patch('/me/notification-prefs')
      .set(auth)
      .send({ telegram: { leads: false } })
      .expect(200);
    await notices.create(owner.tenantId, { type: 'lead.created', title: 'Nuevo lead: Pepe 4' });
    expect(await received('Pepe 4', 1)).toEqual(['-222']);
    await http()
      .patch('/settings/telegram/group')
      .set(auth)
      .send({ telegram: { leads: false } })
      .expect(200);
    await notices.create(owner.tenantId, { type: 'lead.created', title: 'Nuevo lead: Pepe 5' });
    expect(await received('Pepe 5', 1)).toEqual([]);

    // Sin detalle: el tipo de aviso, sin nombres.
    await http().put('/settings/telegram').set(auth).send({ detail: false }).expect(200);
    client.sentForTests.length = 0;
    await notices.create(owner.tenantId, {
      type: 'incident.created',
      title: 'Nueva incidencia: gotera de Pepe',
      body: 'En el trastero de Pepe',
    });
    expect((await received('Incidencia nueva', 2)).length).toBe(2);
    expect(client.sentForTests.some((m) => m.text.includes('Pepe'))).toBe(false);

    // Apagado en el negocio: no sale nada.
    await http().put('/settings/telegram').set(auth).send({ enabled: false }).expect(200);
    client.sentForTests.length = 0;
    await notices.create(owner.tenantId, { type: 'incident.created', title: 'Otra' });
    await pause(700);
    expect(client.sentForTests).toEqual([]);

    // /stop desde el chat y quitar el grupo desde el panel.
    await botMessage('/stop', { id: 111, type: 'private' });
    expect((await http().get('/me/telegram').set(auth)).body.linked).toBe(false);
    await http().delete('/settings/telegram/group').set(auth).expect(204);
    expect(await db.telegramChat.count({ where: { tenantId: owner.tenantId } })).toBe(0);
  }, 90_000);

  it('solo el propietario toca los ajustes y un chat que bloquea el bot se olvida', async () => {
    const owner = await registerVerifiedUser(app, 'tg-block');
    const auth = { Authorization: `Bearer ${owner.accessToken}` };
    await setTenantPlan(owner.slug, 'pro');
    const manager = await scopedUser(app, owner, { role: 'manager', facilityIds: [], tag: 'tgm' });
    await http().get('/settings/telegram').set(manager).expect(403);
    await http().put('/settings/telegram').set(auth).send({ enabled: true }).expect(200);

    // El simulador responde 403 a los chats `gone…`.
    await db.telegramChat.create({
      data: { tenantId: owner.tenantId, userId: owner.userId, chatId: 'gone-1' },
    });
    await app
      .get(NotificationsService)
      .create(owner.tenantId, { type: 'lead.created', title: 'Nuevo lead' });
    let left = 1;
    for (let i = 0; i < 50 && left; i++) {
      await pause(100);
      left = await db.telegramChat.count({ where: { tenantId: owner.tenantId } });
    }
    expect(left).toBe(0);
  });
});
