import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEMO_TENANT_TAG, renderAdminEmail } from '@storageos/shared';
import { Queue } from 'bullmq';

import { withTimeout } from '../../common/with-timeout';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import type { Env } from '../../config/env.schema';
import type { EmailSendJobData } from '../email/email-send.processor';

/** Con Redis caído, encolar se queda esperando: no se bloquea la publicación. */
const QUEUE_TIMEOUT_MS = 10_000;

export interface ServiceStatusEmail {
  incidentId: string;
  event: 'opened' | 'resolved';
  status: 'degraded' | 'incident';
  /** Qué pasa o, al resolver, la nota de cierre. */
  message: string | null;
}

/**
 * Correo opcional a los propietarios al abrir y al resolver una incidencia.
 * Solo sale si quien publica lo marca; es un aviso de servicio (sin baja).
 */
@Injectable()
export class ServiceStatusEmailService {
  private readonly logger = new Logger(ServiceStatusEmailService.name);
  private readonly webBase: string;

  constructor(
    private readonly admin: PrismaAdminService,
    @InjectQueue(QUEUE_EMAIL) private readonly emailQueue: Queue,
    config: ConfigService<Env, true>,
  ) {
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  /**
   * Propietarios activos y verificados de los negocios que no están de baja ni
   * son la demo. Una vez por dirección.
   */
  async recipients(): Promise<{ id: string; email: string; tenantId: string }[]> {
    const owners = await this.admin.user.findMany({
      where: {
        role: 'owner',
        isActive: true,
        emailVerifiedAt: { not: null },
        tenant: {
          deletedAt: null,
          status: { not: 'cancelled' },
          NOT: { tags: { has: DEMO_TENANT_TAG } },
        },
      },
      select: { id: true, email: true, tenantId: true },
      orderBy: { id: 'asc' },
    });
    const byEmail = new Map(owners.map((o) => [o.email.toLowerCase(), o]));
    return [...byEmail].map(([email, o]) => ({ ...o, email }));
  }

  async send(mail: ServiceStatusEmail): Promise<{ recipients: number } | { error: string }> {
    const at = mail.event === 'opened' ? 'openedEmailAt' : 'resolvedEmailAt';
    const count = mail.event === 'opened' ? 'openedEmailCount' : 'resolvedEmailCount';
    // Se reserva antes de enviar: de cada incidencia sale una vez.
    const claimed = await this.admin.platformServiceIncident.updateMany({
      where: { id: mail.incidentId, [at]: null },
      data: { [at]: new Date() },
    });
    if (claimed.count === 0) return { recipients: 0 };
    try {
      const recipients = await this.recipients();
      const { subject, body } = this.compose(mail);
      const rendered = renderAdminEmail(body);
      if (recipients.length > 0) {
        await withTimeout(
          this.emailQueue.addBulk(
            recipients.map((r) => ({
              name: JOB_EMAIL_SEND,
              data: {
                to: r.email,
                kind: 'service_status',
                aboutTenantId: r.tenantId,
                subject,
                html: rendered.html,
                text: rendered.text,
              } satisfies EmailSendJobData,
              opts: { jobId: `service-${mail.event}-${mail.incidentId}-${r.id}` },
            })),
          ),
          QUEUE_TIMEOUT_MS,
        );
      }
      await this.admin.platformServiceIncident.update({
        where: { id: mail.incidentId },
        data: { [count]: recipients.length },
      });
      return { recipients: recipients.length };
    } catch (err) {
      this.logger.error(`[estado] correo a los propietarios: ${(err as Error).message}`);
      await this.admin.platformServiceIncident
        .update({ where: { id: mail.incidentId }, data: { [at]: null } })
        .catch(() => undefined);
      return { error: 'No se ha podido enviar el correo a los propietarios.' };
    }
  }

  private compose(mail: ServiceStatusEmail): { subject: string; body: string } {
    const url = `${this.webBase}/estado`;
    const link = `Puedes seguirlo aquí: [${url}](${url})`;
    if (mail.event === 'resolved') {
      return {
        subject: 'Resuelto: TrasterOS vuelve a funcionar con normalidad',
        body: [
          'Hola, la incidencia de TrasterOS está resuelta y todo vuelve a funcionar con normalidad.',
          ...(mail.message ? [mail.message] : []),
          link,
        ].join('\n\n'),
      };
    }
    return {
      subject:
        mail.status === 'incident'
          ? 'Tenemos una incidencia en TrasterOS'
          : 'Algunas partes de TrasterOS no funcionan con normalidad',
      body: [
        'Hola, queremos que lo sepas: ahora mismo hay un problema en TrasterOS y estamos en ello.',
        ...(mail.message ? [mail.message] : []),
        link,
      ].join('\n\n'),
    };
  }
}
