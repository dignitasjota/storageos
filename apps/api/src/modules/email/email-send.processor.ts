import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';

import { JOB_EMAIL_SEND, QUEUE_EMAIL } from '../queues/queue-names';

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

  constructor(private readonly email: EmailService) {
    super();
  }

  async process(job: Job<EmailSendJobData>): Promise<void> {
    if (job.name !== JOB_EMAIL_SEND) {
      this.logger.warn(`Job desconocido en ${QUEUE_EMAIL}: ${job.name}`);
      return;
    }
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
    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts.attempts ?? 1;
    await this.email.sendRendered({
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
      finalAttempt: attempt >= maxAttempts,
    });
  }
}
