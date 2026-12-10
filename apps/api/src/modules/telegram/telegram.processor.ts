import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { QUEUE_TELEGRAM } from '../queues/queue-names';

import { TelegramBotService } from './telegram-bot.service';
import { TelegramApiError, TelegramClient } from './telegram.client';

import type { TelegramSendJobData } from './telegram-dispatch.service';

/** Envía los mensajes encolados; reintenta solo los fallos pasajeros. */
@Processor(QUEUE_TELEGRAM, { concurrency: 3 })
export class TelegramProcessor extends WorkerHost {
  private readonly logger = new Logger(TelegramProcessor.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly bot: TelegramBotService,
    private readonly client: TelegramClient,
  ) {
    super();
  }

  async process(job: Job<TelegramSendJobData>): Promise<void> {
    await this.deliver(job.data);
  }

  async deliver({ tenantId, chatRowId, text, url }: TelegramSendJobData): Promise<void> {
    const [bot, chat] = await Promise.all([
      this.bot.active(),
      this.admin.telegramChat.findFirst({ where: { id: chatRowId, tenantId } }),
    ]);
    if (!bot || !chat) return;
    try {
      await this.client.send(bot.token, { chatId: chat.chatId, text, url });
    } catch (err) {
      if (!(err instanceof TelegramApiError)) throw err;
      if (err.chatGone) {
        await this.admin.telegramChat.deleteMany({ where: { id: chat.id } });
        this.logger.log(`[telegram] chat desconectado: ${err.message}`);
        return;
      }
      if (err.retryable) throw err;
      throw new UnrecoverableError(err.message);
    }
  }
}
