import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { EmailWatchService } from './email-watch.service';

@Injectable()
export class EmailWatchCron {
  private readonly logger = new Logger(EmailWatchCron.name);

  constructor(private readonly watch: EmailWatchService) {}

  @Cron('25 * * * *', { name: 'email-watch.check' })
  async run(): Promise<void> {
    try {
      await this.watch.check();
    } catch (err) {
      this.logger.error(`email-watch.check falló: ${(err as Error).message}`);
    }
  }
}
