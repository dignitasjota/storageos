import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformDunningService } from './platform-dunning.service';

/**
 * Tarea diaria de los recordatorios de impago, a las 08:00 de Madrid. Sin
 * gatear por `WORKERS_ENABLED_IN_API` (es ligera y no usa BullMQ); corre en el
 * API y se reserva una vez al día entre réplicas. Hace lo mismo que «Ejecutar
 * ahora» (`runDaily`): cada parte por su lado, un fallo no tumba el resto.
 */
@Injectable()
export class PlatformDunningCron {
  private readonly logger = new Logger(PlatformDunningCron.name);

  constructor(
    private readonly dunning: PlatformDunningService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('0 8 * * *', { name: 'platform-dunning.daily', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'platform-dunning.daily'))) return;
      await this.dunning.runDaily();
    } catch (err) {
      this.logger.error(
        `Recordatorios de impago: la tarea diaria falló: ${(err as Error).message}`,
      );
    }
  }
}
