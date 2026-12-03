import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformRenewalNoticeService } from './platform-renewal-notice.service';

/**
 * Aviso de renovación a quien paga a mano, cada día a las 09:00 de Madrid. Sin
 * gatear por `WORKERS_ENABLED_IN_API` (ligera, sin BullMQ, como los
 * recordatorios de impago); se reserva una vez al día entre réplicas.
 */
@Injectable()
export class PlatformRenewalNoticeCron {
  private readonly logger = new Logger(PlatformRenewalNoticeCron.name);

  constructor(
    private readonly notices: PlatformRenewalNoticeService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('0 9 * * *', { name: 'platform-renewal-notices.daily', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-renewal-notices.daily'))) return;
      const res = await this.notices.run();
      if (res.sent + res.undelivered > 0) {
        this.logger.log(
          `Avisos de renovación: ${res.sent} enviados, ${res.undelivered} sin entregar.`,
        );
      }
    } catch (err) {
      this.logger.error(`Avisos de renovación: la tarea diaria falló: ${(err as Error).message}`);
    }
  }
}
