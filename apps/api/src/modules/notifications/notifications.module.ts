import { Module } from '@nestjs/common';

import { WORKERS_ENABLED_IN_API } from '../../config/workers-enabled';
import { AuthModule } from '../auth/auth.module';
import { NoticeHoldModule } from '../notice-hold/notice-hold.module';
import { PushModule } from '../push/push.module';
import { TelegramCoreModule } from '../telegram/telegram-core.module';

import { NoticeDigestCron, NoticeDigestService } from './notice-digest.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * Notificaciones in-app (feed de actividad del tenant). Escucha eventos de
 * dominio y los registra; el panel los muestra en el bell del header.
 */
@Module({
  imports: [AuthModule, NoticeHoldModule, PushModule, TelegramCoreModule],
  controllers: [NotificationsController],
  providers: [
    NotificationsService,
    NoticeDigestService,
    ...(WORKERS_ENABLED_IN_API ? [NoticeDigestCron] : []),
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
