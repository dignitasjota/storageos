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
    const { resolvedNotices } = await loadDeliveryPrefs(this.admin);
    if (!resolvedNotices) return true;
    const title = `Resuelto: ${incident.title}`;
    const body = `Ha estado así ${durationText(now.getTime() - incident.openedAt.getTime())}.`;
    const url = this.chat.panelUrl(link);
    const warn = (what: string) => (err: unknown) => {
      this.logger.warn(`Aviso de resuelto ${what}: ${(err as Error).message}`);
    };
    await this.admin.superAdminNotification
      .create({ data: { type: 'alerts.resolved', title, body, link } })
      .catch(warn('en el panel'));
    await this.chat
      .send(`✅ ${title}\n${body}\n${url}`, incident.alertType)
      .catch(warn('por chat'));
    await this.platformAlerts
      .emailAdmins({
        kind: incident.alertType,
        subject: `[TrasterOS] ${title}`,
        html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(url)}">Ver en el panel</a></p>`,
        text: `${body}\n\n${url}`,
      })
      .catch(warn('por correo'));
    return true;
  }
}
