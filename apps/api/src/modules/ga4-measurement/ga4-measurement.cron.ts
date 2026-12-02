import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { Ga4MeasurementService } from './ga4-measurement.service';

/**
 * Cada 5 minutos: reintenta los envíos a GA4 (Measurement Protocol) que
 * fallaron o se quedaron a medias. Solo con `ENABLE_WORKERS_IN_API=true` (en
 * producción, el worker).
 */
@Injectable()
export class Ga4MeasurementCron {
  private readonly logger = new Logger(Ga4MeasurementCron.name);

  constructor(private readonly measurement: Ga4MeasurementService) {}

  @Cron('*/5 * * * *', { name: 'ga4-measurement.retry' })
  async run(): Promise<void> {
    const sent = await this.measurement.retryDue();
    if (sent > 0) this.logger.log(`[ga4-mp] ${sent} eventos reenviados a GA4`);
  }
}
