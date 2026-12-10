import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { NoticeHoldModule } from '../notice-hold/notice-hold.module';

import { TelegramBotService } from './telegram-bot.service';
import { TelegramDispatchService } from './telegram-dispatch.service';
import { TelegramClient } from './telegram.client';
import { TelegramProcessor } from './telegram.processor';

/**
 * Envío de avisos por Telegram. Sin controladores: lo usan las notificaciones
 * del panel, también desde el worker (que es quien envía en producción).
 */
@Module({
  imports: [NoticeHoldModule],
  providers: [
    TelegramClient,
    TelegramBotService,
    TelegramDispatchService,
    ...(WORKERS_ENABLED_IN_API ? [TelegramProcessor] : []),
  ],
  exports: [TelegramClient, TelegramBotService, TelegramDispatchService],
})
export class TelegramCoreModule {}
