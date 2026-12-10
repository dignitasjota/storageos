import { Module } from '@nestjs/common';

import { NoticeHoldService } from './notice-hold.service';

/** Silencio y agrupado de avisos; lo usan el push y Telegram. */
@Module({
  providers: [NoticeHoldService],
  exports: [NoticeHoldService],
})
export class NoticeHoldModule {}
