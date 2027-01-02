import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { cronProblem } from '../../common/cron-run-context';
import { NoticeHoldService, type HeldBatch } from '../notice-hold/notice-hold.service';
import { PushService } from '../push/push.service';
import { TelegramDispatchService } from '../telegram/telegram-dispatch.service';

/**
 * Envía los avisos que estaban esperando (horas de silencio o agrupados). Cada
 * lote se recoge una sola vez, así que puede correr en varias réplicas.
 */
@Injectable()
export class NoticeDigestService {
  private readonly logger = new Logger(NoticeDigestService.name);

  constructor(
    private readonly holds: NoticeHoldService,
    private readonly push: PushService,
    private readonly telegram: TelegramDispatchService,
  ) {}

  async flush(now = new Date()): Promise<number> {
    const batches = await this.holds.takeDue(now);
    for (const batch of batches) await this.send(batch, now);
    return batches.length;
  }

  private async send(batch: HeldBatch, now: Date): Promise<void> {
    try {
      if (batch.channel === 'push') await this.push.sendDigest(batch, now);
      else await this.telegram.sendDigest(batch, now);
    } catch (err) {
      cronProblem(this.logger, `[avisos] resumen (${batch.channel}): ${(err as Error).message}`);
      await this.holds.giveBack(batch, now);
    }
  }
}

/** Cada minuto, donde corren los workers. */
@Injectable()
export class NoticeDigestCron {
  private readonly logger = new Logger(NoticeDigestCron.name);

  constructor(private readonly digest: NoticeDigestService) {}

  @Cron('* * * * *', { name: 'notifications.digest' })
  async run(): Promise<void> {
    try {
      await this.digest.flush();
    } catch (err) {
      cronProblem(this.logger, `[avisos] resumen: ${(err as Error).message}`);
    }
  }
}
