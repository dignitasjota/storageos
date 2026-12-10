import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { aiPackOffer } from '@storageos/shared';
import { Queue } from 'bullmq';

import { currentMonth } from '../../common/format';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { NotificationsService } from '../notifications/notifications.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { WhatsappAiLimitsService } from './whatsapp-ai-limits.service';

import type { Env } from '../../config/env.schema';

/** Fallos pasajeros seguidos antes de avisar (los de clave o saldo, al primero). */
export const TRANSIENT_FAILURES_BEFORE_ALERT = 3;
const MAX_ERROR_LENGTH = 300;

export type NoAiReason = 'limit_reached' | 'platform_unavailable' | 'own_key_missing';

type PackOffer = NonNullable<ReturnType<typeof aiPackOffer>>;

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
    private readonly limits: WhatsappAiLimitsService,
  ) {}

  /**
   * Cómo puede ampliar sus respuestas, para decirlo en un aviso (null si no se
   * le ofrece ningún paquete o lo tiene suspendido por un pago pendiente).
   */
  private async packToOffer(tenantId: string): Promise<PackOffer | null> {
    const pack = await this.limits.packFor(tenantId).catch(() => null);
    return pack ? aiPackOffer(pack) : null;
  }

  async platformSucceeded(): Promise<void> {
    await this.safe('estado de la plataforma', async () => {
      await this.admin.$executeRaw`
        UPDATE platform_whatsapp_ai_settings
        SET last_ok_at = now(), failing_since = NULL, failure_count = 0`;
    });
  }

  async platformFailed(error: string, permanent: boolean, hasBackup = false): Promise<void> {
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
          body: `${
            hasBackup
              ? 'El asistente está intentando responder con el proveedor de respaldo.'
              : 'El asistente no puede responder con ella y está pasando las conversaciones a los negocios.'
          } ${message}`,
          link: '/admin/whatsapp-ai',
        },
      });
    });
  }

  async backupSucceeded(): Promise<void> {
    await this.safe('estado del respaldo', async () => {
      await this.admin.$executeRaw`
        UPDATE platform_whatsapp_ai_settings
        SET backup_last_ok_at = now(), backup_failing_since = NULL, backup_failure_count = 0`;
    });
  }

  /** Igual que el principal: un aviso por episodio. */
  async backupFailed(error: string, permanent: boolean): Promise<void> {
    await this.safe('fallo del respaldo', async () => {
      const message = error.slice(0, MAX_ERROR_LENGTH);
      const rows = await this.admin.$queryRaw<{ backup_failure_count: number }[]>`
        UPDATE platform_whatsapp_ai_settings
        SET backup_last_error = ${message}, backup_last_error_at = now(),
            backup_failure_count = backup_failure_count + 1,
            backup_failing_since = COALESCE(backup_failing_since, now())
        RETURNING backup_failure_count`;
      const count = rows[0]?.backup_failure_count ?? 0;
      if (!permanent && count < TRANSIENT_FAILURES_BEFORE_ALERT) return;
      const claimed = await this.admin.$executeRaw`
        UPDATE platform_whatsapp_ai_settings
        SET backup_failure_notified_at = now()
        WHERE backup_failing_since IS NOT NULL
          AND (backup_failure_notified_at IS NULL
               OR (backup_failure_notified_at < backup_failing_since
                   AND backup_failure_notified_at < now() - interval '1 hour'))`;
      if (claimed === 0) return;
      await this.admin.superAdminNotification.create({
        data: {
          type: 'whatsapp_ai.failing',
          title: 'El proveedor de respaldo de la IA de WhatsApp está fallando',
          body: `Las conversaciones que no pueda contestar ninguno pasan a los negocios. ${message}`,
          link: '/admin/whatsapp-ai',
        },
      });
    });
  }

  /** Último fallo con las conversaciones de un negocio (lista del panel admin). */
  async tenantError(tenantId: string, error: string): Promise<void> {
    await this.safe('último error del negocio', async () => {
      await this.admin.tenantWhatsappSettings.updateMany({
        where: { tenantId },
        data: { aiLastError: error.slice(0, MAX_ERROR_LENGTH), aiLastErrorAt: new Date() },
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
      if (limit) await this.tellSuperAdmin(tenantId, 'reached');
      const pack = limit ? await this.packToOffer(tenantId) : null;
      const body = {
        limit_reached: pack
          ? `Hasta el mes que viene responde tu equipo. ${pack.text} También puedes poner tu propia clave de IA.`
          : 'Hasta el mes que viene responde tu equipo. Si pones tu propia clave de IA, el asistente seguirá contestando.',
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
        pack,
      });
    });
  }

  /** Tras una respuesta con la IA de la plataforma: ¿toca avisar del límite? */
  async afterPlatformReply(tenantId: string, used: number, limit: number, hasOwnKey: boolean) {
    if (used >= limit) await this.limitReached(tenantId, hasOwnKey);
    else if (used >= Math.ceil(limit * 0.8)) await this.nearLimit(tenantId, used, limit, hasOwnKey);
  }

  /** Acaba de gastar la última respuesta del mes. */
  private async limitReached(tenantId: string, hasOwnKey: boolean): Promise<void> {
    if (!hasOwnKey) return this.noAi(tenantId, 'limit_reached');
    await this.safe('aviso del 100 %', async () => {
      const { key } = currentMonth();
      const claimed = await this.admin.tenantWhatsappSettings.updateMany({
        where: {
          tenantId,
          OR: [{ aiLimitNotifiedMonth: null }, { aiLimitNotifiedMonth: { not: key } }],
        },
        data: { aiLimitNotifiedMonth: key },
      });
      if (claimed.count === 0) return;
      await this.tellSuperAdmin(tenantId, 'reached');
      const pack = await this.packToOffer(tenantId);
      await this.tellTenant(tenantId, {
        type: 'whatsapp.ai_limit_near',
        title: 'El asistente de WhatsApp ha gastado las respuestas del mes',
        body: `Sigue respondiendo con tu clave de IA hasta el mes que viene.${
          pack ? ` Si prefieres seguir con la IA de TrasterOS: ${pack.text}` : ''
        }`,
        pack,
      });
    });
  }

  /** Aviso (una vez al mes) al llegar al 80 % de las respuestas. */
  private async nearLimit(tenantId: string, used: number, limit: number, hasOwnKey: boolean) {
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
      await this.tellSuperAdmin(tenantId, 'near');
      const pack = await this.packToOffer(tenantId);
      await this.tellTenant(tenantId, {
        type: 'whatsapp.ai_limit_near',
        title: 'Al asistente de WhatsApp le quedan pocas respuestas este mes',
        body: `${
          hasOwnKey
            ? `Lleva ${used} de ${limit}. Al llegar al límite seguirá respondiendo con tu clave de IA.`
            : `Lleva ${used} de ${limit}. Al llegar al límite responderá tu equipo hasta el mes que viene; con tu propia clave de IA seguiría contestando.`
        }${pack ? ` ${pack.text}` : ''}`,
        pack,
      });
    });
  }

  /** Campana y móvil del super admin, solo si lo ha activado en la página. */
  private async tellSuperAdmin(tenantId: string, level: 'near' | 'reached'): Promise<void> {
    await this.safe('aviso al super admin', async () => {
      const settings = await this.admin.platformWhatsappAiSettings.findFirst({
        select: { limitAlertsEnabled: true },
      });
      if (!settings?.limitAlertsEnabled) return;
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      const name = (tenant?.name ?? 'Un negocio').replace(/\s+/g, ' ');
      await this.admin.superAdminNotification.create({
        data: {
          type: 'whatsapp_ai.tenant_limit',
          title:
            level === 'near'
              ? `${name} va por el 80 % de sus respuestas de WhatsApp`
              : `${name} ha gastado sus respuestas de WhatsApp del mes`,
          body: 'Puedes subirle el límite en su ficha o proponerle más respuestas.',
          link: `/admin/tenants/${tenantId}`,
        },
      });
    });
  }

  /**
   * Campana y móvil del equipo, y correo a los propietarios. Con un paquete que
   * ofrecer, el aviso lleva a contratarlo (nunca se contrata solo).
   */
  private async tellTenant(
    tenantId: string,
    { pack = null, ...msg }: { type: string; title: string; body: string; pack?: PackOffer | null },
  ): Promise<void> {
    await this.notifications.create(tenantId, {
      ...msg,
      link: pack ? pack.href : '/settings/whatsapp',
    });
    const [tenant, owners] = await Promise.all([
      this.admin.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      this.admin.user.findMany({
        where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
        select: { email: true },
      }),
    ]);
    if (owners.length === 0) return;
    const base = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
    const text = [
      `Hola, equipo de ${tenant?.name ?? 'tu negocio'}:`,
      '',
      msg.body,
      '',
      ...(pack ? [`Ampliar las respuestas: ${base}${pack.href}`] : []),
      `Ajustes del asistente de WhatsApp: ${base}/settings/whatsapp`,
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
