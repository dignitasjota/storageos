import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { claimDailyCronRun } from '../../common/cron-claim';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { QuoteOfferWatchService } from './quote-offer-watch.service';

/**
 * Cada hora: propuestas abiertas que dejan de valer, cambios del catálogo y
 * recordatorio de las que van a caducar (mejora 3). Ligera: corre en el API y
 * cada ejecución se reserva (con varias réplicas no se hace dos veces; además
 * cada aviso se reserva en la propia propuesta).
 */
@Injectable()
export class QuoteOfferWatchCron {
  private readonly logger = new Logger(QuoteOfferWatchCron.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly watch: QuoteOfferWatchService,
  ) {}

  @Cron('35 * * * *', { name: 'quote-offers.watch', timeZone: 'Europe/Madrid' })
  async hourly(): Promise<void> {
    const hour = new Date().getUTCHours();
    if (!(await claimDailyCronRun(this.admin, `quote-offers.watch-${hour}`))) return;
    try {
      const r = await this.watch.run();
      if (r.invalid || r.changed || r.reminders) {
        this.logger.log(`[propuestas] ${JSON.stringify(r)}`);
      }
    } catch (err) {
      this.logger.error(`[propuestas] tarea horaria: ${String(err)}`);
    }
  }
}
