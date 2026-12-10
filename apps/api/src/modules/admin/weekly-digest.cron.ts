import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { todayInTimezone } from '../../common/format';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { runOnceADay } from './run-once-a-day';
import { WeeklyDigestService } from './weekly-digest.service';

/** Cron semanal (lunes 08:00) que envía el resumen de KPIs al super admin. */
@Injectable()
export class WeeklyDigestCron {
  private readonly logger = new Logger(WeeklyDigestCron.name);

  constructor(
    private readonly digest: WeeklyDigestService,
    private readonly admin: PrismaAdminService,
  ) {}

  /** Los lunes de 08:00 a 12:00: si a las 08:00 no salió, se reintenta. */
  @Cron('0 8-12 * * 1', { name: 'weekly-digest.weekly', timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    try {
      await runOnceADay(this.admin, 'weekly-digest.weekly', todayInTimezone(), async () => {
        const res = await this.digest.sendWeeklyDigest();
        if (res.sent) this.logger.log('weekly-digest.weekly: resumen enviado');
        return res.reason !== 'delivery_failed';
      });
    } catch (err) {
      this.logger.error(`weekly-digest.weekly fallo: ${(err as Error).message}`);
    }
  }
}
