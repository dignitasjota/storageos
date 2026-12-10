import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/env.schema';

const TIMEOUT_MS = 8_000;

export interface TelegramMessage {
  chatId: string;
  text: string;
  /** Botón «Abrir en TrasterOS». */
  url?: string;
}

export class TelegramApiError extends Error {
  constructor(
    message: string,
    /** 0 = sin respuesta. */
    readonly status: number,
  ) {
    super(message);
  }

  /** El chat ya no admite mensajes: bloqueó el bot, lo sacaron o no existe. */
  get chatGone(): boolean {
    return this.status === 403 || (this.status === 400 && /chat not found/i.test(this.message));
  }

  /** Merece la pena reintentarlo más tarde. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/**
 * Bot API de Telegram. Solo se llama a `api.telegram.org`. Con `NODE_ENV=test`
 * no sale nada a la red: los mensajes quedan en `sentForTests`; un token que
 * contiene `invalido` falla y un chat que empieza por `gone` responde 403.
 */
@Injectable()
export class TelegramClient {
  private readonly logger = new Logger(TelegramClient.name);
  private readonly stub: boolean;
  readonly sentForTests: TelegramMessage[] = [];

  constructor(config: ConfigService<Env, true>) {
    this.stub = config.get('NODE_ENV', { infer: true }) === 'test';
  }

  /** Nombre de usuario del bot (comprueba el token). */
  async getMe(token: string): Promise<string> {
    if (this.stub) {
      if (token.includes('invalido')) throw new TelegramApiError('Unauthorized', 401);
      return 'trasteros_test_bot';
    }
    const me = await this.call<{ username: string }>(token, 'getMe', {});
    return me.username;
  }

  async setWebhook(token: string, url: string, secret: string): Promise<void> {
    if (this.stub) return;
    await this.call(token, 'setWebhook', {
      url,
      secret_token: secret,
      allowed_updates: ['message', 'my_chat_member'],
    });
  }

  async deleteWebhook(token: string): Promise<void> {
    if (this.stub) return;
    await this.call(token, 'deleteWebhook', {});
  }

  async send(token: string, message: TelegramMessage): Promise<void> {
    if (this.stub) {
      if (message.chatId.startsWith('gone')) {
        throw new TelegramApiError('Forbidden: bot was blocked by the user', 403);
      }
      this.sentForTests.push(message);
      return;
    }
    await this.call(token, 'sendMessage', {
      chat_id: message.chatId,
      text: message.text,
      disable_web_page_preview: true,
      // Telegram rechaza un botón que no sea https (desarrollo local).
      ...(message.url?.startsWith('https://')
        ? {
            reply_markup: { inline_keyboard: [[{ text: 'Abrir en TrasterOS', url: message.url }]] },
          }
        : {}),
    });
  }

  private async call<T>(token: string, method: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      // El mensaje de `fetch` puede llevar la URL con el token: no se propaga.
      this.logger.warn(`Telegram ${method}: sin respuesta (${(err as Error).name})`);
      throw new TelegramApiError('Telegram no responde', 0);
    }
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: T;
      description?: string;
    } | null;
    if (!res.ok || !json?.ok) {
      throw new TelegramApiError(json?.description ?? `HTTP ${res.status}`, res.status);
    }
    return json.result as T;
  }
}
