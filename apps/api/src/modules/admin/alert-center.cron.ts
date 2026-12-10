import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { AiDownWatchService } from './ai-down-watch.service';
import { AlertHeldService } from './alert-held.service';
import { BusinessInstantWatchService } from './business-instant-watch.service';

/**
 * Tareas del centro de alertas. Corren en el API: no dependen del worker y cada
 * aviso se reserva en la base de datos.
 */
@Injectable()
export class AlertCenterCron {
  private readonly logger = new Logger(AlertCenterCron.name);

  constructor(
    private readonly aiDown: AiDownWatchService,
    private readonly held: AlertHeldService,
    private readonly business: BusinessInstantWatchService,
  ) {}

  @Cron('*/5 * * * *', { name: 'ai-down.check' })
  async checkAi(): Promise<void> {
    await this.safe('ai-down.check', () => this.aiDown.check());
  }

  @Cron('*/10 * * * *', { name: 'alerts.held-release' })
  async releaseHeld(): Promise<void> {
    await this.safe('alerts.held-release', () => this.held.release());
  }

  @Cron('35 * * * *', { name: 'business-instant.check' })
  async checkBusiness(): Promise<void> {
    await this.safe('business-instant.check', () => this.business.check());
  }

  private async safe(name: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.logger.error(`${name} falló: ${(err as Error).message}`);
    }
  }
}
