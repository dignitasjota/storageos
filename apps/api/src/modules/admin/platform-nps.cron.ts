import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformNpsService } from './platform-nps.service';

/**
 * Cada mañana: recuerda una sola vez a quien no contestó una encuesta NPS y
 * lanza la ronda de las encuestas continuas (30 días tras el primer pago y
 * cada 6 meses).
 */
@Injectable()
export class PlatformNpsCron {
  private readonly logger = new Logger(PlatformNpsCron.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly nps: PlatformNpsService,
  ) {}

  @Cron('15 10 * * *', { name: 'platform-nps.daily', timeZone: 'Europe/Madrid' })
  async handle(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-nps.daily'))) return;
      const reminded = await this.nps.sendReminders();
      const rounds = await this.nps.runContinuous();
      if (reminded + rounds > 0) {
        this.logger.log(`[nps] recordatorios: ${reminded}, encuestas continuas nuevas: ${rounds}`);
      }
    } catch (err) {
      this.logger.error(`[nps] ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
