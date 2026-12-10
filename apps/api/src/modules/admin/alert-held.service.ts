import { Injectable, Logger } from '@nestjs/common';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { bypassDelivery } from './alert-delivery';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

/** Un correo retenido que no sale se vuelve a intentar unas pocas veces. */
const MAX_ATTEMPTS = 4;
const RETRY_EVERY_MS = 30 * 60_000;

interface HeldEmail {
  subject: string;
  html: string;
  text: string;
  fallbackTo?: string;
  fallbackToSuperadmins?: boolean;
}

/** Manda lo que esperaba a que terminasen las horas de silencio. */
@Injectable()
export class AlertHeldService {
  private readonly logger = new Logger(AlertHeldService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
  ) {}

  async release(now = new Date()): Promise<{ sent: number }> {
    const rows = await this.admin.platformAlertHeld.findMany({
      where: { releaseAt: { lte: now } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    let sent = 0;
    for (const row of rows) {
      // Con varias réplicas, solo la que lo borra lo envía.
      const { count } = await this.admin.platformAlertHeld.deleteMany({ where: { id: row.id } });
      if (count === 0) continue;
      try {
        if (row.channel === 'email') {
          const mail = row.payload as unknown as HeldEmail;
          // Ya pasó por la tabla de canales cuando se retuvo.
          const delivered = await this.releaseEmail(row.kind, mail);
          if (delivered > 0) sent += 1;
          else if (row.attempts + 1 < MAX_ATTEMPTS) {
            await this.admin.platformAlertHeld.create({
              data: {
                channel: row.channel,
                kind: row.kind,
                payload: row.payload as object,
                attempts: row.attempts + 1,
                releaseAt: new Date(now.getTime() + RETRY_EVERY_MS),
              },
            });
          }
        } else {
          const { text } = row.payload as { text: string };
          if (await this.chat.sendHeld(row.channel as 'telegram' | 'slack', row.kind, text)) {
            sent += 1;
          }
        }
      } catch (err) {
        this.logger.warn(`Aviso retenido (${row.kind}): ${(err as Error).message}`);
      }
    }
    return { sent };
  }

  private releaseEmail(kind: string, mail: HeldEmail): Promise<number> {
    // Como envío «a mano»: no se vuelve a retener aunque aún sea de noche.
    return bypassDelivery(() => this.platformAlerts.emailAdmins({ kind, ...mail }));
  }
}
