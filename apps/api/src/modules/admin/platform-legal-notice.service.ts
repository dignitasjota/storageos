import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { renderAdminEmail } from '@storageos/shared';
import { Queue } from 'bullmq';

import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  PLATFORM_LEGAL_PUBLISHED,
  type PlatformLegalPublishedEvent,
} from '../platform/platform.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AdminSegmentService } from './admin-segment.service';

import type { Env } from '../../config/env.schema';
import type { EmailSendJobData } from '../email/email-send.processor';

/**
 * Cuando el super admin publica una versión de un texto legal pidiendo que se
 * acepte, avisa por correo a los propietarios de los tenants activos y en
 * prueba (es un aviso de servicio: no lleva baja). En su panel ven un aviso
 * con el botón para aceptarla.
 */
@Injectable()
export class PlatformLegalNoticeService {
  private readonly logger = new Logger(PlatformLegalNoticeService.name);
  private readonly webBase: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly segments: AdminSegmentService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    config: ConfigService<Env, true>,
  ) {
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  @OnEvent(PLATFORM_LEGAL_PUBLISHED, { async: true })
  async onPublished(e: PlatformLegalPublishedEvent): Promise<void> {
    try {
      // Se reserva antes de enviar: un mismo aviso no sale dos veces.
      const { count } = await this.admin.platformLegalVersion.updateMany({
        where: { id: e.versionId, noticeSentAt: null, withdrawnAt: null },
        data: { noticeSentAt: new Date(), noticeError: null },
      });
      if (count === 0) return;
      const accepted = await this.admin.platformLegalAcceptance.findMany({
        where: { versionId: e.versionId },
        select: { tenantId: true },
      });
      const done = new Set(accepted.map((a) => a.tenantId));
      const tenants = (await this.segments.tenantsFor({ audience: 'all' })).filter(
        (t) => !done.has(t.id),
      );
      const recipients = await this.segments.recipientsFor(tenants, false);
      // El enlace lleva al texto exacto que se pide aceptar.
      const url = `${this.webBase}/legal/version/${e.versionId}`;
      const mail = renderAdminEmail(
        [
          `Hola, hemos actualizado **${e.title}** de TrasterOS.`,
          `Puedes leer el texto completo aquí: [${url}](${url})`,
          'Al entrar en tu panel verás un aviso para aceptarlo. Si tienes cualquier duda, responde a este correo.',
        ].join('\n\n'),
      );
      if (recipients.length > 0) {
        await this.emailQueue.addBulk(
          recipients.map((r) => ({
            name: JOB_EMAIL_SEND,
            data: {
              to: r.email,
              kind: 'admin_message',
              aboutTenantId: r.tenantId,
              subject: `Hemos actualizado: ${e.title}`,
              html: mail.html,
              text: mail.text,
            } satisfies EmailSendJobData,
          })),
        );
      }
      await this.admin.platformLegalVersion.update({
        where: { id: e.versionId },
        data: { noticeRecipients: recipients.length },
      });
      this.logger.log(`[legal] aviso de «${e.title}» a ${recipients.length} destinatarios`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`[legal] aviso de cambio: ${message}`);
      await this.recordFailure(e, message).catch(() => undefined);
    }
  }

  /** Queda a la vista en la versión (con «Reenviar aviso») y en la campana del admin. */
  private async recordFailure(e: PlatformLegalPublishedEvent, message: string): Promise<void> {
    await this.admin.platformLegalVersion.update({
      where: { id: e.versionId },
      data: { noticeSentAt: null, noticeError: message.slice(0, 500) },
    });
    await this.admin.superAdminNotification.create({
      data: {
        type: 'platform_legal.notice_failed',
        title: 'No se ha enviado el aviso del cambio legal',
        body: `${e.title}: reenvíalo desde Páginas legales → Versiones.`,
        link: '/admin/legal',
      },
    });
  }
}
