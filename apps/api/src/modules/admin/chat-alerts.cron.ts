import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { todayInTimezone } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { ChatAlertsService } from './chat-alerts.service';
import { runOnceADay } from './run-once-a-day';

/** Cada mañana (08:15), lo urgente del «Hoy» por Telegram/Slack. */
@Injectable()
export class ChatAlertsCron {
  private readonly logger = new Logger(ChatAlertsCron.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
  ) {}

  /**
   * De 08:15 a 12:15: si el API se estaba reiniciando o el chat no respondió,
   * se manda en la hora siguiente.
   */
  @Cron('15 8-12 * * *', { name: 'chat-alerts.daily', timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    try {
      await runOnceADay(this.admin, 'chat-alerts.daily', todayInTimezone(), async () => {
        const res = await this.chat.sendDaily();
        if (res.sent) this.logger.log('chat-alerts.daily: aviso enviado');
        // Con canal configurado y sin entregar en ninguno: se reintenta.
        return res.sent || res.reason !== null;
      });
    } catch (err) {
      this.logger.error(`chat-alerts.daily fallo: ${(err as Error).message}`);
    }
  }

  /** Cada hora, las novedades comerciales de los tenants (si está activado). */
  @Cron('5 * * * *', { name: 'chat-alerts.commercial' })
  async commercial(): Promise<void> {
    try {
      const res = await this.chat.sendCommercial();
      if (res.sent) this.logger.log('chat-alerts.commercial: aviso enviado');
    } catch (err) {
      this.logger.error(`chat-alerts.commercial fallo: ${(err as Error).message}`);
    }
  }

  /** Los avisos que no salieron por chat. */
  @Cron('*/10 * * * *', { name: 'chat-alerts.retry' })
  async retry(): Promise<void> {
    try {
      await this.chat.retryPending();
    } catch (err) {
      this.logger.error(`chat-alerts.retry fallo: ${(err as Error).message}`);
    }
  }
}
