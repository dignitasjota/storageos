import { Injectable, Logger } from '@nestjs/common';

import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { loadAiState, WHATSAPP_ON_BACKUP_LABEL } from './ai-down';
import { loadDeliveryPrefs, reminderMinutes } from './alert-delivery';
import { closeIncident, durationText, openIncident } from './alert-incidents';
import { AlertResolvedService } from './alert-resolved.service';
import { ChatAlertsService, oneLine } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type { AdminTodayAiDownDto } from '@storageos/shared';

const REMINDER_HOURS = 24;

/**
 * Avisa cuando una de las dos IA de la plataforma deja de responder: campana,
 * móvil, correo y chat. Una vez por episodio, con recordatorio si sigue.
 */
@Injectable()
export class AiDownWatchService {
  private readonly logger = new Logger(AiDownWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly resolved: AlertResolvedService,
  ) {}

  async check(now = new Date()): Promise<{ notified: string[] }> {
    const { down, lastOkAt } = await loadAiState(this.admin);
    const { reminderHours } = await loadDeliveryPrefs(this.admin);
    const notified: string[] = [];
    for (const ai of down) {
      const key = `ai:${ai.key}`;
      const state =
        (await openIncident(
          this.admin,
          { key, alertType: 'ai_down', title: ai.label },
          reminderMinutes(reminderHours, REMINDER_HOURS),
        )) ?? (ai.onBackup ? null : await this.escalate(key, ai.label));
      if (!state) continue;
      await this.notify(ai, state === 'reminder', now);
      notified.push(ai.key);
    }
    const open = await this.admin.platformAlertIncident.findMany({
      where: { alertType: 'ai_down', key: { notIn: down.map((a) => `ai:${a.key}`) } },
    });
    for (const incident of open) {
      const key = incident.key.slice('ai:'.length) as AdminTodayAiDownDto['key'];
      const ok = lastOkAt[key];
      // Ha vuelto a responder. Si no (se ha apagado), se cierra sin decir nada.
      if (ok && ok > incident.openedAt) {
        await this.resolved.resolve(
          incident.key,
          key === 'whatsapp' ? '/admin/whatsapp-ai' : '/admin/ai',
          now,
        );
      } else {
        await closeIncident(this.admin, incident.key);
      }
    }
    return { notified };
  }

  /**
   * Se avisó de que respondía el respaldo y ahora no responde ninguno: es una
   * noticia nueva, no un recordatorio.
   */
  private async escalate(key: string, title: string): Promise<'new' | null> {
    const { count } = await this.admin.platformAlertIncident.updateMany({
      where: { key, title: WHATSAPP_ON_BACKUP_LABEL },
      data: { title, lastNotifiedAt: new Date() },
    });
    return count > 0 ? 'new' : null;
  }

  private async notify(ai: AdminTodayAiDownDto, reminder: boolean, now: Date): Promise<void> {
    const title = reminder ? `Sigue igual: ${ai.label}` : ai.label;
    const body = [
      ...(ai.onBackup ? ['Las conversaciones se contestan con el proveedor de respaldo.'] : []),
      oneLine(ai.error ?? 'Las peticiones al proveedor están fallando.'),
      ...(reminder
        ? [`Lleva así ${durationText(now.getTime() - new Date(ai.since).getTime())}.`]
        : []),
    ].join(' ');
    const url = this.chat.panelUrl(ai.href);
    const warn = (what: string) => (err: unknown) => {
      this.logger.warn(`Aviso de IA caída ${what}: ${(err as Error).message}`);
    };
    // El primer aviso de WhatsApp en la campana lo pone su propio módulo.
    if (ai.key !== 'whatsapp' || reminder) {
      await this.admin.superAdminNotification
        .create({
          data: {
            type: ai.key === 'whatsapp' ? 'whatsapp_ai.failing' : 'ai.assistant_failing',
            title,
            body,
            link: ai.href,
          },
        })
        .catch(warn('en el panel'));
    }
    await this.chat.send(`⚠️ ${title}\n${body}\n${url}`, 'ai_down').catch(warn('por chat'));
    await this.platformAlerts
      .emailAdmins({
        kind: 'ai_down',
        subject: `[TrasterOS] ${title}`,
        html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(url)}">Revisar la IA</a></p>`,
        text: `${body}\n\n${url}`,
        fallbackToSuperadmins: true,
      })
      .catch(warn('por correo'));
  }
}
