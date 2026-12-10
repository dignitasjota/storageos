import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { emailProviderLabel } from '@storageos/shared';
import { Queue } from 'bullmq';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { PlatformEmailLogService } from '../email/platform-email-log.service';
import { PlatformEmailSettingsService } from '../email/platform-email-settings.service';
import {
  SenderDomainStatusService,
  isKnownUnauthenticated,
} from '../email/sender-domain-status.service';
import { TenantSenderService } from '../email/tenant-sender.service';
import { JOB_COMMUNICATIONS_DISPATCH, QUEUE_COMMUNICATIONS } from '../queues/queues.module';

import { isProviderRejection, messageIdVariants, type DeliveryEvent } from './email-events.parse';

/** Un rechazo que llega más tarde ya no se reenvía: el correo habrá caducado. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

type Provider = 'brevo' | 'resend';

/**
 * El proveedor aceptó un correo y lo rechazó después por un problema suyo o del
 * remitente (dominio sin autenticar, cupo agotado…): se reenvía una sola vez
 * por el otro. Solo si hay respaldo activo, el otro proveedor puede usar ese
 * remitente y el correo se guardó entero (los de acceso a la cuenta no).
 */
@Injectable()
export class EmailRejectionRetryService {
  private readonly logger = new Logger(EmailRejectionRetryService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly mail: EmailService,
    private readonly log: PlatformEmailLogService,
    private readonly settings: PlatformEmailSettingsService,
    private readonly domains: SenderDomainStatusService,
    private readonly senders: TenantSenderService,
    @InjectQueue(QUEUE_COMMUNICATIONS) private readonly queue: Queue,
  ) {}

  /** Correo a un inquilino. Devuelve el proveedor por el que vuelve a salir. */
  async retryCommunication(
    e: DeliveryEvent,
    comm: { id: string; tenantId: string },
  ): Promise<Provider | null> {
    if (!isProviderRejection(e)) return null;
    const sender = await this.senders.resolve(comm.tenantId);
    // Dominio propio del negocio: solo está autenticado en su proveedor.
    if (sender.forceProvider) return null;
    const other = await this.otherProvider(e.provider, sender.from.email);
    if (!other) return null;
    const claimed = await this.admin.communication.updateMany({
      where: {
        id: comm.id,
        autoRetriedAt: null,
        status: { in: ['sent', 'delivered'] },
        createdAt: { gte: new Date(Date.now() - MAX_AGE_MS) },
      },
      data: {
        status: 'pending',
        autoRetriedAt: new Date(),
        retryProvider: other,
        errorMessage: `${e.reason} · Se reenvía por ${emailProviderLabel(other)}`.slice(0, 1000),
      },
    });
    if (claimed.count === 0) return null;
    // Si la cola fallara, el barrido de pendientes lo vuelve a encolar.
    await this.queue.add(JOB_COMMUNICATIONS_DISPATCH, {
      tenantId: comm.tenantId,
      communicationId: comm.id,
    });
    this.logger.warn(`[email-retry] comunicación ${comm.id} reenviada por ${other}`);
    return other;
  }

  /** Correo de la plataforma (su historial). */
  async retryPlatformEmail(e: DeliveryEvent): Promise<Provider | null> {
    if (!isProviderRejection(e)) return null;
    const row = await this.admin.platformEmailLog.findFirst({
      where: {
        providerMessageId: { in: messageIdVariants(e.messageId) },
        autoRetriedAt: null,
        createdAt: { gte: new Date(Date.now() - MAX_AGE_MS) },
        bodyText: { not: null },
        bodyHtml: { not: null },
      },
      select: { id: true },
    });
    if (!row) return null;
    const original = await this.log.forResend(row.id);
    const from = (
      await this.settings.platformSender(original.category ?? undefined, original.kind ?? undefined)
    ).from.email;
    const other = await this.otherProvider(e.provider, from);
    if (!other) return null;
    const claimed = await this.admin.platformEmailLog.updateMany({
      where: { id: row.id, autoRetriedAt: null },
      data: { autoRetriedAt: new Date() },
    });
    if (claimed.count === 0) return null;
    try {
      const res = await this.mail.sendRendered({
        to: original.recipient,
        subject: original.subject,
        html: original.html,
        text: original.text,
        ...(original.kind ? { kind: original.kind } : {}),
        ...(original.category ? { category: original.category } : {}),
        ...(original.fromName ? { fromName: original.fromName } : {}),
        ...(original.replyTo ? { replyTo: { email: original.replyTo } } : {}),
        ...(original.headers ? { headers: original.headers } : {}),
        aboutTenantId: original.tenantId,
        aboutCustomerId: original.customerId,
        aboutLeadId: original.leadId,
        resendOfId: row.id,
        forceProvider: other,
        noAutoRetry: true,
      });
      if (res.suppressed) return null;
    } catch (err) {
      // El reenvío fallido queda en «Correos enviados» con su motivo.
      this.logger.warn(`[email-retry] ${row.id} por ${other}: ${(err as Error).message}`);
      return null;
    }
    this.logger.warn(`[email-retry] correo ${row.id} reenviado por ${other}`);
    return other;
  }

  private async otherProvider(failed: Provider, from: string): Promise<Provider | null> {
    const other: Provider = failed === 'brevo' ? 'resend' : 'brevo';
    if (!this.settings.isConfigured(other)) return null;
    // Con el respaldo apagado (o sin ese proveedor en el orden) no se usa.
    if (!(await this.settings.sendOrder()).includes(other)) return null;
    const domain = from.split('@')[1];
    if (!domain) return null;
    const status = await this.domains.cached(domain);
    return isKnownUnauthenticated(status[other]) ? null : other;
  }
}
