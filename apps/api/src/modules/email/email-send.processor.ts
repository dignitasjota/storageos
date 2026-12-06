import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';

import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

import { AnnouncementRecipientTracker } from './announcement-recipient-tracker';
import { EmailService } from './email.service';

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
    // Ya enviado (o enviándose en otro trabajo): no se repite.
    if (recipientId && !(await this.recipients.claim(recipientId))) return;
    let result;
    try {
      result = await this.send(job.data);
    } catch (err) {
      if (recipientId) {
        const final = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        await this.recipients.failed(recipientId, err, final);
      }
      throw err;
    }
    if (recipientId) await this.recipients.sent(recipientId, to, announcementId, result);
  }

  private send(data: EmailSendJobData) {
    const { to, category, kind, subject, html, text, headers, announcementId, fromName, replyTo } =
      data;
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
    });
  }
}
