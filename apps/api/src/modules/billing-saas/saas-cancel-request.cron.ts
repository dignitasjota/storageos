import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { SaasCancelRequestService } from './saas-cancel-request.service';

/**
 * Cron diario (00:15, hora de España) que aplica las bajas pedidas por pago
 * manual cuyo periodo ya venció sin pago. Va antes del dunning (08:00), así
 * una baja pedida no pasa a impago ni recibe recordatorios. Una sola réplica
 * lo ejecuta (`claimDailyCronRun`).
 */
@Injectable()
export class SaasCancelRequestCron {
  private readonly logger = new Logger(SaasCancelRequestCron.name);

  constructor(
    private readonly service: SaasCancelRequestService,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('15 0 * * *', { name: 'saas-cancel-request.daily', timeZone: 'Europe/Madrid' })
  async run(): Promise<void> {
    try {
      if (!(await claimDailyCronRun(this.admin, 'saas-cancel-request.daily'))) return;
      await this.service.applyDue();
    } catch (err) {
      this.logger.error(`saas-cancel-request.daily fallo: ${(err as Error).message}`);
    }
  }
}
