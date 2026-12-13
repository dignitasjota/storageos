import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';

import { claimAlert } from '../admin/alert-state';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { WebhooksService } from './webhooks.service';

import type { Env } from '../../config/env.schema';

/** El aviso de que la limpieza falla, como mucho una vez al día. */
const FAILURE_NOTICE_MINUTES = 20 * 60;

/**
 * Tareas programadas de los envíos de webhooks. Aisladas en clase propia para
 * mantener `WebhooksService` sin dependencias de `@nestjs/schedule` y poder
 * condicionar su registro con `WORKERS_ENABLED_IN_API`:
 *  - limpieza nocturna (04:30 UTC, tras las demás limpiezas para no coincidir),
 *    con el plazo elegido en el panel o, si no, `WEBHOOK_DELIVERIES_RETENTION_DAYS`;
 *  - repaso de envíos que se quedaron «pendientes» sin trabajo en la cola.
 */
@Injectable()
export class WebhooksCleanupService {
  private readonly logger = new Logger(WebhooksCleanupService.name);

  constructor(
    private readonly service: WebhooksService,
    private readonly config: ConfigService<Env, true>,
    private readonly admin: PrismaAdminService,
  ) {}

  @Cron('30 4 * * *', { name: 'webhooks.deliveries.cleanup' })
  async dailyCleanup(): Promise<void> {
    const serverDays = this.config.get('WEBHOOK_DELIVERIES_RETENTION_DAYS', { infer: true });
    try {
      const { retentionDays } = await this.service.retention(serverDays);
      const { deleted } = await this.service.runCleanup(retentionDays, { automatic: true });
      if (deleted > 0) {
        this.logger.log(
          `webhook_deliveries cleanup: borrados ${deleted} deliveries > ${retentionDays} dias`,
        );
      }
    } catch (err) {
      this.logger.error(
        `webhook_deliveries cleanup fallo: ${(err as Error).message}`,
        (err as Error).stack,
      );
      await this.notifyFailure((err as Error).message).catch((e: unknown) => {
        this.logger.error(`No se pudo avisar del fallo de la limpieza: ${(e as Error).message}`);
      });
    }
  }

  @Cron('*/15 * * * *', { name: 'webhooks.deliveries.requeue-stuck' })
  async requeueStuck(): Promise<void> {
    try {
      const { requeued, expired } = await this.service.requeueStuck();
      if (requeued + expired > 0) {
        this.logger.warn(
          `Envíos atascados: ${requeued} reencolados, ${expired} dados por fallidos`,
        );
      }
    } catch (err) {
      this.logger.error(`webhooks requeue-stuck fallo: ${(err as Error).message}`);
    }
  }

  private async notifyFailure(reason: string): Promise<void> {
    if (!(await claimAlert(this.admin, 'webhooks_cleanup', 'failed', FAILURE_NOTICE_MINUTES))) {
      return;
    }
    await this.admin.superAdminNotification.create({
      data: {
        type: 'webhooks.cleanup_failed',
        title: 'La limpieza nocturna de webhooks ha fallado',
        body: reason.slice(0, 300),
        link: '/admin/webhooks?tab=cleanup',
      },
    });
  }
}
