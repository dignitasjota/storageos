import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { AdminTodayToolsService } from './admin-today-tools.service';

/** Cada hora: la foto de la tendencia y los resúmenes personales que tocan. */
@Injectable()
export class TodayToolsCron {
  private readonly logger = new Logger(TodayToolsCron.name);

  constructor(private readonly tools: AdminTodayToolsService) {}

  @Cron('2 * * * *', { name: 'today-tools.hourly', timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    try {
      await this.tools.recordDay();
      await this.tools.sendDueSummaries();
    } catch (err) {
      this.logger.error(`today-tools.hourly falló: ${(err as Error).message}`);
    }
  }
}
