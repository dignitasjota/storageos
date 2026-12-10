import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, Queue, UnrecoverableError } from 'bullmq';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_TELEGRAM_SEND, QUEUE_TELEGRAM } from '../queues/queue-names';

import { TelegramBotService } from './telegram-bot.service';
import { noticeTelegramDisconnected } from './telegram-disconnected';
import { TELEGRAM_JOB_OPTIONS, type TelegramSendJobData } from './telegram-dispatch.service';
import { TelegramApiError, TelegramClient } from './telegram.client';

/** Un aviso de hace más de esto ya no sirve (p. ej. con el worker parado). */
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Veces que se aplaza un mensaje porque Telegram pide esperar. */
const MAX_DEFERRALS = 30;

/**
 * Envía los mensajes encolados; reintenta solo los fallos pasajeros. Telegram
 * admite unos 30 mensajes por segundo del bot: el limitador vale para todos los
 * workers a la vez.
 */
@Processor(QUEUE_TELEGRAM, { concurrency: 3, limiter: { max: 25, duration: 1000 } })
export class TelegramProcessor extends WorkerHost {
  private readonly logger = new Logger(TelegramProcessor.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly bot: TelegramBotService,
    private readonly client: TelegramClient,
    @InjectQueue(QUEUE_TELEGRAM) private readonly queue: Queue,
  ) {
    super();
  }

  async process(job: Job<TelegramSendJobData>): Promise<void> {
    await this.deliver(job.data);
  }

  async deliver(data: TelegramSendJobData): Promise<void> {
    const { tenantId, chatRowId, text, url } = data;
    if (data.createdAt && Date.now() - data.createdAt > MAX_AGE_MS) return;
    const [bot, chat] = await Promise.all([
      this.bot.active(),
      this.admin.telegramChat.findFirst({ where: { id: chatRowId, tenantId } }),
    ]);
    if (!bot || !chat) return;
    try {
      await this.client.send(bot.token, { chatId: chat.chatId, text, url });
    } catch (err) {
      if (!(err instanceof TelegramApiError)) throw err;
      // El grupo ha pasado a supergrupo: cambia de identificador y se reenvía.
      const { migrateTo, retryAfter } = err.parameters;
      if (migrateTo && !chat.userId) {
        await this.admin.telegramChat.updateMany({
          where: { id: chat.id },
          data: { chatId: migrateTo },
        });
        await this.client.send(bot.token, { chatId: migrateTo, text, url });
        return;
      }
      if (err.chatGone) {
        const { count } = await this.admin.telegramChat.deleteMany({ where: { id: chat.id } });
        if (count > 0) await noticeTelegramDisconnected(this.admin, [chat], 'blocked');
        this.logger.log(`[telegram] chat desconectado: ${err.message}`);
        return;
      }
      // Demasiados mensajes a ese chat: se manda cuando Telegram diga, sin
      // gastar los reintentos ni frenar a los demás.
      const deferrals = data.deferrals ?? 0;
      if (retryAfter && deferrals < MAX_DEFERRALS) {
        await this.queue.add(
          JOB_TELEGRAM_SEND,
          { ...data, deferrals: deferrals + 1 } satisfies TelegramSendJobData,
          { ...TELEGRAM_JOB_OPTIONS, delay: (retryAfter + 1) * 1000 },
        );
        return;
      }
      if (err.botRejected) await this.bot.reportRejected();
      if (err.retryable) throw err;
      throw new UnrecoverableError(err.message);
    }
  }
}
