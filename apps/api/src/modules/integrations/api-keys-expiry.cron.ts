import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { ApiKeysService } from './api-keys.service';

/** Aviso diario de las claves de API que caducan pronto. */
@Injectable()
export class ApiKeysExpiryCron {
  private readonly logger = new Logger(ApiKeysExpiryCron.name);

  constructor(private readonly apiKeys: ApiKeysService) {}

  @Cron('0 8 * * *', { name: 'api-keys.expiry-notice', timeZone: 'Europe/Madrid' })
  async daily(): Promise<void> {
    try {
      const notified = await this.apiKeys.notifyExpiring();
      if (notified > 0) this.logger.log(`Claves de API que caducan pronto: ${notified} avisos`);
    } catch (err) {
      this.logger.error(`api-keys expiry-notice fallo: ${(err as Error).message}`);
    }
  }
}
