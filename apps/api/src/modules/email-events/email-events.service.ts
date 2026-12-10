import { Injectable, Logger } from '@nestjs/common';
import { emailProviderLabel, suggestEmailFix } from '@storageos/shared';

import { emailEquals, literalStartsWith } from '../../common/insensitive-match';
import { applyMarketingOptOutByEmail } from '../../common/marketing/opt-out';
import { optOutPlatformNews } from '../../common/marketing/platform-news-opt-out';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailSuppressionsService } from '../email/email-suppressions.service';
import { PlatformEmailLogService } from '../email/platform-email-log.service';
import { NotificationsService } from '../notifications/notifications.service';

import { SOFT_BOUNCE_PREFIX, messageIdVariants, type DeliveryEvent } from './email-events.parse';
import { EmailRejectionRetryService } from './email-rejection-retry.service';

/** Un aviso igual al super admin, como mucho cada 24 h. */
const SUPER_ADMIN_DEDUP_MS = 24 * 60 * 60 * 1000;

/**
 * Aplica los avisos de entrega de Brevo/Resend a las comunicaciones: Brevo y
 * Resend ACEPTAN un envío y lo rechazan o rebotan DESPUÉS (remitente sin
 * autenticar, buzón inexistente…). Sin esto, la comunicación se quedaba en
 * «enviado» para siempre y nadie se enteraba.
 *
 * - entregado → `delivered` (también tras un rebote temporal: el reintento llegó);
 * - rebote permanente / bloqueado / email inválido → `bounced` + motivo;
 * - rebote temporal → `bounced` con «Rebote temporal: …» (el proveedor lo sigue
 *   intentando; no bloquea la dirección) y aviso al equipo, con la dirección
 *   corregida si parece mal escrita (`@gmial.com`);
 * - error del proveedor → `failed` + motivo;
 *   en ambos casos se avisa al equipo del tenant (notificación in-app).
 * - Rechazo por un problema del proveedor o del remitente → se reenvía una vez
 *   por el otro proveedor (`EmailRejectionRetryService`); si ese reenvío
 *   también falla, entonces se avisa.
 * - Rechazos de correos que no están en Comunicaciones (los de la plataforma,
 *   los de acceso al portal…) → aviso al super admin (deduplicado por motivo).
 * - Lista de supresión: un rebote permanente (o dirección inválida/bloqueada)
 *   bloquea la dirección para todo; una queja de spam da de baja comercial al
 *   destinatario en ese tenant, o, si el correo era de la plataforma, de las
 *   novedades y ofertas de TrasterOS (`platform_news_opt_outs`).
 */
@Injectable()
export class EmailEventsService {
  private readonly logger = new Logger(EmailEventsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly notifications: NotificationsService,
    private readonly suppressions: EmailSuppressionsService,
    private readonly platformLog: PlatformEmailLogService,
    private readonly retry: EmailRejectionRetryService,
  ) {}

  /**
   * Anota que ha llegado un aviso del proveedor (Correo saliente enseña el
   * último): así se sabe si el webhook está conectado. Como mucho una
   * escritura por minuto.
   */
  async markReceived(provider: 'brevo' | 'resend'): Promise<void> {
    const field = provider === 'brevo' ? 'brevoEventsLastAt' : 'resendEventsLastAt';
    const now = new Date();
    try {
      const updated = await this.admin.platformEmailSettings.updateMany({
        where: {
          OR: [{ [field]: null }, { [field]: { lt: new Date(now.getTime() - 60_000) } }],
        },
        data: { [field]: now },
      });
      if (updated.count === 0 && !(await this.admin.platformEmailSettings.findFirst())) {
        // Dos avisos a la vez con la tabla vacía: solo uno la crea.
        await this.admin.platformEmailSettings
          .create({ data: { [field]: now } })
          .catch((err: unknown) => {
            if ((err as { code?: string }).code !== 'P2002') throw err;
          });
      }
    } catch (err) {
      this.logger.warn(`[email-events] no se pudo anotar el aviso: ${(err as Error).message}`);
    }
  }

  async apply(events: DeliveryEvent[]): Promise<{ matched: number }> {
    let matched = 0;
    for (const e of events) {
      try {
        if (await this.applyOne(e)) matched++;
      } catch (err) {
        this.logger.warn(
          `[email-events] ${e.provider} ${e.messageId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return { matched };
  }

  private async applyOne(e: DeliveryEvent): Promise<boolean> {
    const comm = await this.admin.communication.findFirst({
      where: { providerMessageId: { in: messageIdVariants(e.messageId) }, channel: 'email' },
      select: {
        id: true,
        tenantId: true,
        recipient: true,
        customerId: true,
        leadId: true,
        contractId: true,
        invoiceId: true,
        isMarketing: true,
        source: true,
      },
    });
    const recipient = e.recipient ?? comm?.recipient ?? null;

    if (e.outcome === 'complained') {
      if (!comm) return this.applyPlatformComplaint(e);
      await this.applyComplaint(e, comm, recipient);
      return true;
    }
    // Brevo mete en sus bloqueados a quien se queja: su «blocked» posterior no
    // puede dejar a esa dirección sin facturas ni accesos de ningún tenant.
    const blockedAfterComplaint =
      e.suppressReason === 'blocked' && recipient ? await this.hasComplained(recipient) : false;
    if (e.suppressReason && recipient && !blockedAfterComplaint) {
      await this.suppressions.suppress({
        email: recipient,
        tenantId: null,
        scope: 'all',
        reason: e.suppressReason,
        provider: e.provider,
        detail: e.reason,
      });
    }

    if (!comm) {
      // Correo de la plataforma (verificación, facturas de la suscripción…):
      // se actualiza su historial.
      const platform = await this.platformLog.applyDelivery(messageIdVariants(e.messageId), e);
      const retriedBy = platform ? await this.retry.retryPlatformEmail(e) : null;
      // Un rebote temporal se reintenta: el super admin solo se entera de los definitivos.
      if (e.outcome !== 'delivered' && e.outcome !== 'soft_bounced') {
        await this.notifySuperAdmin(e, platform, retriedBy);
      }
      return platform;
    }

    const softBounced = {
      status: 'bounced' as const,
      errorMessage: { startsWith: SOFT_BOUNCE_PREFIX },
    };
    if (e.outcome === 'delivered') {
      await this.admin.communication.updateMany({
        where: { id: comm.id, OR: [{ status: 'sent' }, softBounced] },
        data: {
          status: 'delivered',
          deliveredAt: e.occurredAt,
          failedAt: null,
          errorMessage: null,
        },
      });
      return true;
    }

    // Fallo del proveedor: sale por el otro y de momento no se molesta al
    // negocio (el super admin sí se entera: hay algo que arreglar).
    const retriedBy = await this.retry.retryCommunication(e, comm);
    if (retriedBy) {
      await this.notifySuperAdmin(e, false, retriedBy);
      return true;
    }

    const data = {
      status: e.outcome === 'failed' ? ('failed' as const) : ('bounced' as const),
      failedAt: e.occurredAt,
      errorMessage: e.reason,
    };
    const updated = await this.admin.communication.updateMany({
      where: { id: comm.id, status: { in: ['processing', 'sent', 'delivered'] } },
      data,
    });
    if (updated.count === 0) {
      // Tras un rebote temporal llega el definitivo: se cambia el motivo, sin
      // volver a avisar.
      if (e.outcome !== 'soft_bounced') {
        await this.admin.communication.updateMany({ where: { id: comm.id, ...softBounced }, data });
      }
      return true;
    }
    // Una campaña o el win-back: un aviso por envío y día, no uno por rebote.
    if (comm.isMarketing) {
      await this.notifyMarketingUndelivered(comm.tenantId, comm.source);
      return true;
    }
    const suggestion = suggestEmailFix(comm.recipient);
    const hint = suggestion
      ? `¿Está bien escrito? Quizá sea ${suggestion}.`
      : e.outcome === 'soft_bounced'
        ? 'Se seguirá intentando unas horas; si no llega, comprueba su email.'
        : null;
    const body = [e.reason, hint].filter(Boolean).join(' · ');
    await this.notifications.create(comm.tenantId, {
      type: 'communication.undelivered',
      title:
        e.outcome === 'soft_bounced'
          ? `No le está llegando un correo a ${comm.recipient}`
          : `No se pudo entregar un correo a ${comm.recipient}`,
      ...(body ? { body } : {}),
      link: comm.customerId ? `/customers/${comm.customerId}` : '/communications',
      contractId: comm.contractId,
      invoiceId: comm.invoiceId,
    });
    return true;
  }

  private async hasComplained(email: string): Promise<boolean> {
    const address = email.trim().toLowerCase();
    const [tenantComplaint, platformComplaint] = await Promise.all([
      this.admin.emailSuppression.findFirst({
        where: { email: address, reason: 'complaint' },
        select: { id: true },
      }),
      this.admin.platformNewsOptOut.findFirst({
        where: { email: address, source: 'spam_complaint' },
        select: { email: true },
      }),
    ]);
    return !!tenantComplaint || !!platformComplaint;
  }

  /**
   * Queja de spam sobre un correo de la plataforma (no está en las
   * Comunicaciones de ningún tenant): la dirección queda de baja de las
   * novedades y ofertas de TrasterOS, el correo se marca «Marcó spam» en
   * Correos enviados y se avisa al super admin. Los correos necesarios
   * (cuenta, facturas de la suscripción, avisos de pago) siguen saliendo, y las
   * campañas de los tenants no se tocan: antes se creaba una supresión
   * «solo comerciales» sin tenant que cortaba las campañas de todos ellos y
   * que los envíos de la plataforma no consultaban.
   */
  private async applyPlatformComplaint(e: DeliveryEvent): Promise<boolean> {
    const row = await this.platformLog.markComplaint(messageIdVariants(e.messageId), e.occurredAt);
    const recipient = e.recipient ?? row?.recipient ?? null;
    if (!recipient) return !!row;
    const created = await optOutPlatformNews(this.admin, {
      email: recipient,
      source: 'spam_complaint',
      emailLogId: row?.id ?? null,
    });
    const users = await this.admin.user.findMany({
      where: { email: emailEquals(recipient) },
      select: { id: true, tenantId: true },
      take: 20,
    });
    for (const u of users) {
      await this.admin.auditLog
        .create({
          data: {
            tenantId: u.tenantId,
            userId: null,
            action: 'user.platform_news_opted_out',
            entityType: 'User',
            entityId: u.id,
            changes: { channel: 'spam_complaint', provider: e.provider },
          },
        })
        .catch(() => undefined);
    }
    // Un aviso por dirección y día (Brevo puede repetir la queja).
    const recent = await this.admin.superAdminNotification.findFirst({
      where: {
        type: 'email.spam_complaint',
        title: literalStartsWith(`${recipient} `),
        createdAt: { gte: new Date(Date.now() - SUPER_ADMIN_DEDUP_MS) },
      },
      select: { id: true },
    });
    if (!recent) {
      const tenantId = row?.tenantId ?? (users.length === 1 ? users[0]!.tenantId : null);
      await this.admin.superAdminNotification.create({
        data: {
          type: 'email.spam_complaint',
          title: `${recipient} marcó como spam un correo de TrasterOS`,
          body: created
            ? 'Queda dado de baja de las novedades y ofertas (anuncios comerciales, resumen mensual y retención). Los correos de su cuenta siguen saliendo.'
            : 'Ya estaba dado de baja de las novedades y ofertas. Los correos de su cuenta siguen saliendo.',
          link: tenantId ? `/admin/tenants/${tenantId}` : '/admin/email-log?status=complained',
        },
      });
    }
    this.logger.log(`[email-events] queja de spam de la plataforma: ${recipient}`);
    return !!row;
  }

  /**
   * Queja de spam: el destinatario no recibe más comunicaciones comerciales de
   * ese tenant (los correos necesarios —facturas, accesos— siguen saliendo).
   */
  private async applyComplaint(
    e: DeliveryEvent,
    comm: { tenantId: string; customerId: string | null; leadId: string | null },
    recipient: string | null,
  ): Promise<void> {
    if (!recipient) return;
    await this.suppressions.suppress({
      email: recipient,
      tenantId: comm.tenantId,
      scope: 'marketing',
      reason: 'complaint',
      provider: e.provider,
      detail: e.reason,
    });
    const now = new Date();
    if (comm.customerId) {
      await this.admin.customer.updateMany({
        where: { id: comm.customerId, marketingOptOutAt: null },
        data: { marketingOptOutAt: now },
      });
    }
    if (comm.leadId) {
      await this.admin.lead.updateMany({
        where: { id: comm.leadId, marketingOptOutAt: null },
        data: { marketingOptOutAt: now },
      });
    }
    // La baja va por email: también las otras fichas con esa dirección.
    await applyMarketingOptOutByEmail(this.admin, comm.tenantId, recipient, now);
    await this.notifications.create(comm.tenantId, {
      type: 'communication.complaint',
      title: `${recipient} marcó un correo como spam`,
      body: 'Ya no recibirá campañas ni ofertas. Los correos de su contrato siguen saliendo.',
      link: comm.customerId ? `/customers/${comm.customerId}` : '/communications',
    });
  }

  /**
   * Correos de una campaña (o del win-back) que no llegan: un aviso al día por
   * envío, con enlace a sus resultados; los rebotes se ven en «Resultados».
   */
  private async notifyMarketingUndelivered(tenantId: string, source: string | null): Promise<void> {
    const campaignId = source?.startsWith('campaign:') ? source.slice('campaign:'.length) : null;
    const link = campaignId ? `/campaigns?campaign=${campaignId}` : '/campaigns';
    const recent = await this.admin.notification.findFirst({
      where: {
        tenantId,
        type: 'campaign.undelivered',
        link,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (recent) return;
    const campaign = campaignId
      ? await this.admin.campaign.findFirst({
          where: { id: campaignId, tenantId },
          select: { name: true },
        })
      : null;
    await this.notifications.create(tenantId, {
      type: 'campaign.undelivered',
      title: campaign
        ? `Algunos correos de la campaña «${campaign.name}» no llegaron`
        : 'Algunos correos del win-back no llegaron',
      body: 'Las direcciones que rebotan ya no reciben más campañas. Míralas en sus resultados.',
      link,
    });
  }

  private async notifySuperAdmin(
    e: DeliveryEvent,
    inPlatformLog = false,
    retriedBy: string | null = null,
  ): Promise<void> {
    const provider = e.provider === 'brevo' ? 'Brevo' : 'Resend';
    const body = [
      e.reason ?? 'Sin motivo indicado',
      retriedBy ? `Se ha reenviado por ${emailProviderLabel(retriedBy)}.` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const recent = await this.admin.superAdminNotification.findFirst({
      where: {
        type: 'email.provider_rejected',
        body,
        createdAt: { gte: new Date(Date.now() - SUPER_ADMIN_DEDUP_MS) },
      },
      select: { id: true },
    });
    if (recent) return;
    await this.admin.superAdminNotification.create({
      data: {
        type: 'email.provider_rejected',
        title: `${provider} no entregó un correo${e.recipient ? ` a ${e.recipient}` : ''}`,
        body,
        link: inPlatformLog ? '/admin/email-log' : '/admin/email',
      },
    });
  }
}
