import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { JOB_EXPIRED_REASON } from '@storageos/shared';
import { Job } from 'bullmq';

import { jobExpired } from '../queues/job-expiry';
import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AnnouncementRecipientTracker } from './announcement-recipient-tracker';
import { EmailService } from './email.service';
import { PlatformEmailLogService } from './platform-email-log.service';

import type { PlatformEmailKind, PlatformSenderCategory } from '@storageos/shared';

export interface EmailSendJobData {
  to: string;
  /** Tipo de correo de la plataforma → su remitente (panel admin → Correo saliente). */
  category?: PlatformSenderCategory;
  /** Correo concreto → tipo de remitente y texto de `{tipo}` del nombre. */
  kind?: PlatformEmailKind;
  subject: string;
  html: string;
  text: string;
  /** Cabeceras extra (p. ej. `List-Unsubscribe` de un anuncio comercial). */
  headers?: Record<string, string>;
  announcementId?: string;
  /** Destinatario guardado del anuncio (reserva antes de enviar y deja su estado). */
  announcementRecipientId?: string;
  /** Remitente con el nombre del comercial y respuestas a su email. */
  fromName?: string;
  replyTo?: { email: string; name?: string };
  /**
   * Tenant al que se refiere (historial de correos). `null` = de ninguno; sin
   * él, se deduce del destinatario.
   */
  aboutTenantId?: string | null;
  aboutCustomerId?: string | null;
  aboutLeadId?: string | null;
}

/**
 * Worker BullMQ que envía un email ad-hoc encolado (broadcasts del super admin).
 * Reintentos + backoff los aporta la config por defecto de la cola; un fallo se
 * propaga para que BullMQ reintente.
 */
@Processor(QUEUE_EMAIL, { concurrency: 5 })
export class EmailSendProcessor extends WorkerHost {
  private readonly logger = new Logger(EmailSendProcessor.name);

  constructor(
    private readonly email: EmailService,
    private readonly recipients: AnnouncementRecipientTracker,
    private readonly log: PlatformEmailLogService,
  ) {
    super();
  }

  async process(job: Job<EmailSendJobData>): Promise<void> {
    if (job.name !== JOB_EMAIL_SEND) {
      this.logger.warn(`Job desconocido en ${QUEUE_EMAIL}: ${job.name}`);
      return;
    }
    const { to, announcementId } = job.data;
    const recipientId = job.data.announcementRecipientId;
    if (jobExpired(QUEUE_EMAIL, job)) {
      await this.discard(job);
      return;
    }
    // Ya enviado (o enviándose en otro trabajo): no se repite.
    if (recipientId && !(await this.recipients.claim(recipientId))) return;
    const attempt = job.attemptsMade + 1;
    const finalAttempt = attempt >= (job.opts.attempts ?? 1);
    let result;
    try {
      result = await this.send(job, attempt, finalAttempt);
    } catch (err) {
      if (recipientId) await this.recipients.failed(recipientId, err, finalAttempt);
      throw err;
    }
    if (recipientId) await this.recipients.sent(recipientId, to, announcementId, result);
  }

  /** Caducado: no sale, y queda anotado en «Correos enviados» como fallido. */
  private async discard(job: Job<EmailSendJobData>): Promise<void> {
    const d = job.data;
    this.logger.warn(`[email] trabajo ${job.id ?? '?'} caducado: no se envía`);
    await this.log.record({
      to: d.to,
      subject: d.subject,
      text: d.text,
      html: d.html,
      kind: d.kind,
      category: d.category,
      announcementId: d.announcementId,
      ...(d.aboutTenantId !== undefined ? { tenantId: d.aboutTenantId } : {}),
      customerId: d.aboutCustomerId ?? null,
      leadId: d.aboutLeadId ?? null,
      ...(job.id ? { jobKey: `email:${job.id}:${job.timestamp}` } : {}),
      status: 'failed',
      error: JOB_EXPIRED_REASON,
      // El reenvío automático de correos fallidos no lo recoge.
      noAutoRetry: true,
    });
    if (d.announcementRecipientId) {
      await this.recipients.failed(d.announcementRecipientId, new Error(JOB_EXPIRED_REASON), true);
    }
  }

  private send(job: Job<EmailSendJobData>, attempt: number, finalAttempt: boolean) {
    const {
      to,
      category,
      kind,
      subject,
      html,
      text,
      headers,
      announcementId,
      fromName,
      replyTo,
      aboutTenantId,
      aboutCustomerId,
      aboutLeadId,
    } = job.data;
    return this.email.sendRendered({
      to,
      ...(category ? { category } : {}),
      ...(kind ? { kind } : {}),
      subject,
      html,
      text,
      ...(headers ? { headers } : {}),
      ...(announcementId ? { announcementId } : {}),
      ...(fromName ? { fromName } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(aboutTenantId !== undefined ? { aboutTenantId } : {}),
      ...(aboutCustomerId ? { aboutCustomerId } : {}),
      ...(aboutLeadId ? { aboutLeadId } : {}),
      // Un correo, una fila: los reintentos de este trabajo actualizan la suya.
      // El id del trabajo se repite si Redis se vacía: va con su fecha.
      ...(job.id ? { logKey: `email:${job.id}:${job.timestamp}` } : {}),
      attempt,
      finalAttempt,
    });
  }
}
