import { Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';

import { PAUSE_AFTER_MS, PAUSE_MIN_FAILURES } from './webhook-limits';

/**
 * Cómo le va a cada webhook: cuenta los fallos seguidos, pausa el que falla
 * siempre (y avisa al negocio en la campana, sin correos) y lo reactiva en
 * cuanto una entrega sale bien. Nunca lanza: apuntar la salud no puede hacer
 * que un envío se repita.
 */
@Injectable()
export class WebhookHealthService {
  private readonly logger = new Logger(WebhookHealthService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** El destino no ha respondido bien a un aviso real (las pruebas no cuentan). */
  async recordFailure(webhookId: string, now = new Date()): Promise<void> {
    try {
      const rows = await this.admin.$queryRaw<
        {
          tenant_id: string;
          name: string;
          failing_since: Date;
          consecutive_failures: number;
          paused_at: Date | null;
        }[]
      >`
        UPDATE webhooks
        SET failing_since = COALESCE(failing_since, ${now}),
            consecutive_failures = consecutive_failures + 1
        WHERE id = ${webhookId}::uuid AND is_active AND revoked_at IS NULL
        RETURNING tenant_id, name, failing_since, consecutive_failures, paused_at`;
      const hook = rows[0];
      if (!hook || hook.paused_at) return;
      if (hook.consecutive_failures < PAUSE_MIN_FAILURES) return;
      if (now.getTime() - new Date(hook.failing_since).getTime() < PAUSE_AFTER_MS) return;
      // Solo pausa (y avisa) quien llega primero.
      const { count } = await this.admin.webhook.updateMany({
        where: { id: webhookId, pausedAt: null },
        data: { pausedAt: now },
      });
      if (count === 0) return;
      await this.audit.write({
        action: 'integration.webhook_paused',
        tenantId: hook.tenant_id,
        entityType: 'Webhook',
        entityId: webhookId,
        changes: { failures: hook.consecutive_failures },
      });
      await this.notifications.createForPermission(hook.tenant_id, 'integrations:manage', {
        type: 'webhook.paused',
        title: `Hemos pausado el webhook «${hook.name}»`,
        body: 'Lleva un día sin responder bien a ningún aviso. Cuando tu servidor funcione, envía una prueba: si sale bien se reactiva solo y podrás reintentar lo que falló.',
        link: `/settings/webhooks/${webhookId}`,
      });
    } catch (err) {
      this.logger.error(`No se pudo anotar el fallo de ${webhookId}: ${(err as Error).message}`);
    }
  }

  /** Una entrega correcta (también una prueba): se olvidan los fallos y la pausa. */
  async recordSuccess(webhookId: string): Promise<void> {
    try {
      const resumed = await this.admin.webhook.updateMany({
        where: { id: webhookId, pausedAt: { not: null } },
        data: { pausedAt: null, failingSince: null, consecutiveFailures: 0 },
      });
      if (resumed.count === 0) {
        await this.admin.webhook.updateMany({
          where: { id: webhookId, failingSince: { not: null } },
          data: { failingSince: null, consecutiveFailures: 0 },
        });
        return;
      }
      const hook = await this.admin.webhook.findUnique({
        where: { id: webhookId },
        select: { tenantId: true },
      });
      if (!hook) return;
      await this.audit.write({
        action: 'integration.webhook_resumed',
        tenantId: hook.tenantId,
        entityType: 'Webhook',
        entityId: webhookId,
      });
    } catch (err) {
      this.logger.error(`No se pudo anotar la entrega de ${webhookId}: ${(err as Error).message}`);
    }
  }
}
