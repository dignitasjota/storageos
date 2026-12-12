import { Injectable, Logger } from '@nestjs/common';

import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { loadDeliveryPrefs } from './alert-delivery';
import { closeIncident, durationText } from './alert-incidents';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

/**
 * Cierra un problema del que se avisó y, si el super admin lo ha pedido, le
 * dice que se ha resuelto por los mismos canales que el aviso.
 */
@Injectable()
export class AlertResolvedService {
  private readonly logger = new Logger(AlertResolvedService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
  ) {}

  async resolve(key: string, link: string, now = new Date()): Promise<boolean> {
    const incident = await closeIncident(this.admin, key);
    if (!incident) return false;
    await this.announce(
      `Resuelto: ${incident.title}`,
      `Ha estado así ${durationText(now.getTime() - incident.openedAt.getTime())}.`,
      incident.alertType,
      link,
    );
    return true;
  }

  /** Varios problemas que se arreglan a la vez: un solo mensaje. */
  async resolveTogether(keys: string[], link: string, now = new Date()): Promise<number> {
    const closed = [];
    for (const key of keys) {
      const incident = await closeIncident(this.admin, key);
      if (incident) closed.push(incident);
    }
    if (closed.length === 0) return 0;
    const lines = closed.map(
      (i) => `${i.title} (${durationText(now.getTime() - i.openedAt.getTime())})`,
    );
    await this.announce(
      `Resuelto: ${closed.length} problemas`,
      lines.join('\n'),
      closed[0]!.alertType,
      link,
    );
    return closed.length;
  }

  private async announce(
    title: string,
    body: string,
    alertType: string,
    link: string,
  ): Promise<void> {
    const { resolvedNotices } = await loadDeliveryPrefs(this.admin);
    if (!resolvedNotices) return;
    const url = this.chat.panelUrl(link);
    const warn = (what: string) => (err: unknown) => {
      this.logger.warn(`Aviso de resuelto ${what}: ${(err as Error).message}`);
    };
    await this.admin.superAdminNotification
      .create({ data: { type: 'alerts.resolved', title, body, link } })
      .catch(warn('en el panel'));
    await this.chat.send(`✅ ${title}\n${body}\n${url}`, alertType).catch(warn('por chat'));
    await this.platformAlerts
      .emailAdmins({
        kind: alertType,
        subject: `[TrasterOS] ${title}`,
        html: `<p>${escapeHtml(body).replace(/\n/g, '<br>')}</p><p><a href="${escapeHtml(url)}">Ver en el panel</a></p>`,
        text: `${body}\n\n${url}`,
      })
      .catch(warn('por correo'));
  }
}
