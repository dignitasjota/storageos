import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type { SendEmailResult } from './providers/email-provider';

/** Una reserva de más de 10 minutos es de un trabajo que se cayó: se puede retomar. */
const CLAIM_STALE_MS = 10 * 60_000;

/**
 * Estado de cada destinatario de un anuncio mientras su correo pasa por la
 * cola `email`. El trabajo reserva su fila antes de enviar (dos trabajos del
 * mismo destinatario —un reintento manual, una reanudación— no envían dos
 * veces) y la deja `sent`, `skipped` (dirección bloqueada) o, tras el último
 * reintento, `failed`.
 */
@Injectable()
export class AnnouncementRecipientTracker {
  private readonly logger = new Logger(AnnouncementRecipientTracker.name);

  constructor(private readonly admin: PrismaAdminService) {}

  /** ¿Puede enviarlo este trabajo? Solo si sigue pendiente y nadie lo está enviando. */
  async claim(id: string): Promise<boolean> {
    const stale = new Date(Date.now() - CLAIM_STALE_MS);
    const res = await this.admin.platformAnnouncementRecipient.updateMany({
      where: { id, status: 'pending', OR: [{ claimedAt: null }, { claimedAt: { lt: stale } }] },
      data: { claimedAt: new Date() },
    });
    return res.count > 0;
  }

  async sent(
    id: string,
    email: string,
    announcementId: string | undefined,
    result: SendEmailResult,
  ) {
    try {
      // La fila del historial la devuelve el envío (un correo, una fila); la
      // búsqueda queda para un envío que no la devuelva.
      const log = result.logId
        ? { id: result.logId }
        : announcementId
          ? await this.admin.platformEmailLog.findFirst({
              where: { announcementId, recipient: email.toLowerCase() },
              orderBy: { createdAt: 'desc' },
              select: { id: true },
            })
          : null;
      await this.admin.platformAnnouncementRecipient.update({
        where: { id },
        data: result.suppressed
          ? {
              status: 'skipped',
              reason: 'blocked',
              claimedAt: null,
              emailLogId: log?.id ?? null,
            }
          : {
              status: 'sent',
              reason: null,
              claimedAt: null,
              sentAt: new Date(),
              providerMessageId: result.providerMessageId ?? null,
              emailLogId: log?.id ?? null,
            },
      });
    } catch (err) {
      this.logger.warn(
        `[announcement-recipient] ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Un fallo: en el último reintento queda `failed`; si no, libera la reserva. */
  async failed(id: string, error: unknown, final: boolean): Promise<void> {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await this.admin.platformAnnouncementRecipient
      .updateMany({
        where: { id, status: 'pending' },
        data: final ? { status: 'failed', reason, claimedAt: null } : { claimedAt: null, reason },
      })
      .catch(() => undefined);
  }
}
