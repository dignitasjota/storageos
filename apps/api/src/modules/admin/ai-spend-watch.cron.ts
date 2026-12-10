import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { AiSpendWatchService } from './ai-spend-watch.service';

/** Cada hora, el gasto de IA del mes frente a su aviso. */
@Injectable()
export class AiSpendWatchCron {
  private readonly logger = new Logger(AiSpendWatchCron.name);

  constructor(private readonly watch: AiSpendWatchService) {}

  @Cron('20 * * * *', { name: 'ai-spend-watch.check' })
  async run(): Promise<void> {
    try {
      await this.watch.check();
    } catch (err) {
      this.logger.error(`ai-spend-watch.check falló: ${(err as Error).message}`);
    }
  }
}
