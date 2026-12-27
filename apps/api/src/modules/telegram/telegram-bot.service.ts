import { randomBytes, timingSafeEqual } from 'node:crypto';

import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CryptoService } from '../../common/crypto/crypto.service';
import { isSealedSecret, TELEGRAM_WEBHOOK_AAD } from '../../common/crypto/telegram-webhook-secret';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { noticeTelegramDisconnected } from './telegram-disconnected';
import { TelegramClient } from './telegram.client';

import type { Env } from '../../config/env.schema';
import type { AdminTelegramSettingsDto } from '@storageos/shared';

const AAD = 'platform-telegram-bot';
/** El webhook es público: el secreto no se lee de la base en cada petición. */
const SECRET_CACHE_MS = 30_000;
const REJECTED_MESSAGE =
  'Telegram rechaza el token del bot (se ha revocado o cambiado): vuelve a pegarlo. Mientras tanto no sale ningún aviso.';

export interface ActiveBot {
  token: string;
  username: string;
}

/** El bot de la plataforma: uno para todos los negocios. */
@Injectable()
export class TelegramBotService {
  private readonly webhookUrl: string;
  private cachedSecret: { value: string | null; until: number } | null = null;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly crypto: CryptoService,
    private readonly client: TelegramClient,
    config: ConfigService<Env, true>,
  ) {
    this.webhookUrl = `${config.get('API_BASE_URL', { infer: true }).replace(/\/$/, '')}/webhooks/telegram`;
  }

  /** El bot configurado, o null. */
  async active(): Promise<ActiveBot | null> {
    const row = await this.admin.platformTelegramSettings.findFirst();
    if (!row?.botTokenEncrypted || !row.botUsername) return null;
    return {
      token: this.crypto.decryptString(row.botTokenEncrypted, AAD),
      username: row.botUsername,
    };
  }

  async settings(): Promise<AdminTelegramSettingsDto> {
    const row = await this.admin.platformTelegramSettings.findFirst();
    return {
      configured: Boolean(row?.botTokenEncrypted),
      botUsername: row?.botUsername ?? null,
      webhookUrl: this.webhookUrl,
      webhookError: row?.webhookError ?? null,
    };
  }

  /** Comprueba el token con Telegram y registra el webhook; vacío = quitar. */
  async save(botToken: string): Promise<AdminTelegramSettingsDto> {
    this.cachedSecret = null;
    const row =
      (await this.admin.platformTelegramSettings.findFirst()) ??
      (await this.admin.platformTelegramSettings.create({ data: {} }));
    if (!botToken) {
      const current = await this.active();
      if (current) await this.client.deleteWebhook(current.token).catch(() => undefined);
      await this.admin.platformTelegramSettings.update({
        where: { id: row.id },
        data: {
          botTokenEncrypted: null,
          botUsername: null,
          webhookSecret: null,
          webhookError: null,
        },
      });
      return this.settings();
    }
    let username: string;
    try {
      username = await this.client.getMe(botToken);
    } catch {
      throw new BadRequestException({
        code: 'telegram_token_invalid',
        message: 'Telegram no reconoce ese token. Cópialo de nuevo desde @BotFather.',
      });
    }
    const previous = await this.active();
    const secret = randomBytes(32).toString('base64url');
    let webhookError: string | null = null;
    try {
      await this.client.setWebhook(botToken, this.webhookUrl, secret);
    } catch (err) {
      webhookError = (err as Error).message.slice(0, 300);
    }
    await this.admin.platformTelegramSettings.update({
      where: { id: row.id },
      data: {
        botTokenEncrypted: this.crypto.encryptString(botToken, AAD),
        botUsername: username,
        webhookSecret: this.crypto.encryptString(secret, TELEGRAM_WEBHOOK_AAD),
        webhookError,
      },
    });
    this.cachedSecret = null;
    // Otro bot: los chats conectados no lo han iniciado y no les llegaría nada.
    if (previous && previous.username !== username) {
      await this.client.deleteWebhook(previous.token).catch(() => undefined);
      const chats = await this.admin.telegramChat.findMany({
        select: { id: true, tenantId: true, userId: true },
      });
      await this.admin.telegramChat.deleteMany({ where: { id: { in: chats.map((c) => c.id) } } });
      await noticeTelegramDisconnected(this.admin, chats, 'bot_changed');
    }
    return this.settings();
  }

  /** ¿La petición del webhook trae el secreto que le dimos a Telegram? */
  async isWebhookSecret(received: string | undefined): Promise<boolean> {
    if (!received) return false;
    if (!this.cachedSecret || this.cachedSecret.until < Date.now()) {
      const row = await this.admin.platformTelegramSettings.findFirst();
      this.cachedSecret = {
        value: this.openWebhookSecret(row?.webhookSecret ?? null),
        until: Date.now() + SECRET_CACHE_MS,
      };
    }
    if (!this.cachedSecret.value) return false;
    const a = Buffer.from(received);
    const b = Buffer.from(this.cachedSecret.value);
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
    // Puede haber cambiado en otra réplica: la próxima vez se vuelve a leer,
    // como mucho una vez cada pocos segundos.
    this.cachedSecret.until = Math.min(this.cachedSecret.until, Date.now() + 5_000);
    return false;
  }

  private openWebhookSecret(stored: string | null): string | null {
    if (!stored || !isSealedSecret(stored)) return stored;
    try {
      return this.crypto.decryptString(stored, TELEGRAM_WEBHOOK_AAD);
    } catch {
      return null;
    }
  }

  /** Telegram ya no admite el token: se dice en el panel y se avisa (una vez al día). */
  async reportRejected(): Promise<void> {
    await this.admin.platformTelegramSettings.updateMany({
      data: { webhookError: REJECTED_MESSAGE },
    });
    const told = await this.admin.superAdminNotification.findFirst({
      where: {
        type: 'telegram.bot_rejected',
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (told) return;
    await this.admin.superAdminNotification.create({
      data: {
        type: 'telegram.bot_rejected',
        title: 'Telegram rechaza el bot',
        body: REJECTED_MESSAGE,
        link: '/admin/telegram',
      },
    });
  }
}
