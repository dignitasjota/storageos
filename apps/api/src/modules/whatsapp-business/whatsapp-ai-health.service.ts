import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';

import { currentMonth } from '../../common/format';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import type { Env } from '../../config/env.schema';

/** Fallos pasajeros seguidos antes de avisar (los de clave o saldo, al primero). */
export const TRANSIENT_FAILURES_BEFORE_ALERT = 3;
const MAX_ERROR_LENGTH = 300;

export type NoAiReason = 'limit_reached' | 'platform_unavailable' | 'own_key_missing';

/**
 * Cómo le va a la IA del asistente de WhatsApp y a quién se avisa cuando deja
 * de responder: al super admin si falla la de la plataforma (una vez por
 * episodio) y al negocio si falla su clave, no tiene IA o se le acaba el mes.
 * Nada de aquí puede romper la respuesta a un mensaje.
 */
@Injectable()
export class WhatsappAiHealthService {
  private readonly logger = new Logger(WhatsappAiHealthService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService<Env, true>,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
  ) {}

  async platformSucceeded(): Promise<void> {
    await this.safe('estado de la plataforma', async () => {
      await this.admin.$executeRaw`
        UPDATE platform_whatsapp_ai_settings
        SET last_ok_at = now(), failing_since = NULL, failure_count = 0`;
    });
  }

  async platformFailed(error: string, permanent: boolean): Promise<void> {
    await this.safe('fallo de la plataforma', async () => {
      const message = error.slice(0, MAX_ERROR_LENGTH);
      const rows = await this.admin.$queryRaw<{ failure_count: number }[]>`
        UPDATE platform_whatsapp_ai_settings
        SET last_error = ${message}, last_error_at = now(),
            failure_count = failure_count + 1,
            failing_since = COALESCE(failing_since, now())
        RETURNING failure_count`;
      const count = rows[0]?.failure_count ?? 0;
      if (!permanent && count < TRANSIENT_FAILURES_BEFORE_ALERT) return;
      // Un aviso por episodio; y si va y viene, como mucho uno por hora.
      const claimed = await this.admin.$executeRaw`
        UPDATE platform_whatsapp_ai_settings
        SET failure_notified_at = now()
        WHERE failing_since IS NOT NULL
          AND (failure_notified_at IS NULL
               OR (failure_notified_at < failing_since
                   AND failure_notified_at < now() - interval '1 hour'))`;
      if (claimed === 0) return;
      await this.admin.superAdminNotification.create({
        data: {
          type: 'whatsapp_ai.failing',
          title: 'La IA de WhatsApp de la plataforma está fallando',
          body: `El asistente no puede responder con ella y está pasando las conversaciones a los negocios. ${message}`,
          link: '/admin/whatsapp-ai',
        },
      });
    });
  }

  async ownSucceeded(tenantId: string): Promise<void> {
    await this.safe('estado de la clave propia', async () => {
      await this.admin.tenantWhatsappSettings.updateMany({
        where: { tenantId, ownAiFailingSince: { not: null } },
        data: { ownAiFailingSince: null },
      });
    });
  }

  async ownFailed(tenantId: string, error: string): Promise<void> {
    await this.safe('fallo de la clave propia', async () => {
      const claimed = await this.admin.tenantWhatsappSettings.updateMany({
        where: { tenantId, ownAiFailingSince: null },
        data: { ownAiFailingSince: new Date() },
      });
      if (claimed.count === 0) return;
      await this.tellTenant(tenantId, {
        type: 'whatsapp.ai_unavailable',
        title: 'Tu clave de IA no funciona en el asistente de WhatsApp',
        body: `Revísala en Configuración → WhatsApp. ${error.slice(0, MAX_ERROR_LENGTH)}`,
      });
    });
  }

  /** El asistente no tiene con qué responder: un aviso al mes por motivo. */
  async noAi(tenantId: string, reason: NoAiReason): Promise<void> {
    await this.safe('aviso sin IA', async () => {
      const { key } = currentMonth();
      const limit = reason === 'limit_reached';
      const claimed = await this.admin.tenantWhatsappSettings.updateMany({
        where: limit
          ? {
              tenantId,
              OR: [{ aiLimitNotifiedMonth: null }, { aiLimitNotifiedMonth: { not: key } }],
            }
          : {
              tenantId,
              OR: [{ aiNoAiNotifiedMonth: null }, { aiNoAiNotifiedMonth: { not: key } }],
            },
        data: limit ? { aiLimitNotifiedMonth: key } : { aiNoAiNotifiedMonth: key },
      });
      if (claimed.count === 0) return;
      const body = {
        limit_reached:
          'Hasta el mes que viene responde tu equipo. Si pones tu propia clave de IA, el asistente seguirá contestando.',
        platform_unavailable:
          'La IA de TrasterOS no está disponible para tu cuenta ahora mismo, así que responde tu equipo. Con tu propia clave de IA el asistente seguiría contestando.',
        own_key_missing:
          'Tu cuenta usa tu propia IA y no hay ninguna clave. Ponla en Configuración → WhatsApp para que el asistente responda.',
      }[reason];
      await this.tellTenant(tenantId, {
        type: 'whatsapp.ai_unavailable',
        title: limit
          ? 'El asistente de WhatsApp ha llegado al límite del mes'
          : 'El asistente de WhatsApp no puede responder',
        body,
      });
    });
  }

  /** Aviso (una vez al mes) al llegar al 80 % de las respuestas. */
  async nearLimit(tenantId: string, used: number, limit: number, hasOwnKey: boolean) {
    if (used < Math.ceil(limit * 0.8) || used >= limit) return;
    await this.safe('aviso del 80 %', async () => {
      const { key } = currentMonth();
      const claimed = await this.admin.tenantWhatsappSettings.updateMany({
        where: {
          tenantId,
          OR: [{ aiNearLimitNotifiedMonth: null }, { aiNearLimitNotifiedMonth: { not: key } }],
        },
        data: { aiNearLimitNotifiedMonth: key },
      });
      if (claimed.count === 0) return;
      await this.tellTenant(tenantId, {
        type: 'whatsapp.ai_limit_near',
        title: 'Al asistente de WhatsApp le quedan pocas respuestas este mes',
        body: hasOwnKey
          ? `Lleva ${used} de ${limit}. Al llegar al límite seguirá respondiendo con tu clave de IA.`
          : `Lleva ${used} de ${limit}. Al llegar al límite responderá tu equipo hasta el mes que viene; con tu propia clave de IA seguiría contestando.`,
      });
    });
  }

  /** Campana y móvil del equipo, y correo a los propietarios. */
  private async tellTenant(
    tenantId: string,
    msg: { type: string; title: string; body: string },
  ): Promise<void> {
    await this.notifications.create(tenantId, { ...msg, link: '/settings/whatsapp' });
    const [tenant, owners] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      this.admin.user.findMany({
        where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
        select: { email: true },
      }),
    ]);
    if (owners.length === 0) return;
    const url = `${this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '')}/settings/whatsapp`;
    const text = [
      `Hola, equipo de ${tenant?.name ?? 'tu negocio'}:`,
      '',
      msg.body,
      '',
      `Ajustes del asistente de WhatsApp: ${url}`,
      '',
      'Un saludo,',
      'El equipo de TrasterOS',
    ].join('\n');
    const html = `<div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#111;line-height:1.6">${escapeHtml(
      text,
    ).replace(/\n/g, '<br>')}</div>`;
    await this.emailQueue.addBulk(
      owners.map((o) => ({
        name: JOB_EMAIL_SEND,
        data: {
          to: o.email,
          kind: 'staff_notice',
          aboutTenantId: tenantId,
          subject: msg.title,
          html,
          text,
        },
      })),
    );
  }

  private async safe(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      this.logger.warn(`whatsapp-ai: ${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
