import { Injectable } from '@nestjs/common';
import {
  type AdminAlertChannel,
  type AdminAlertChannelStatusDto,
  type AdminAlertChannelTestDto,
  type AdminAlertDeliveryDto,
  parseAlertChannelsOff,
  type UpdateAdminAlertDeliveryInput,
} from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';
import { SuperAdminPushService } from '../push/super-admin-push.service';

import { manualAlert } from './alert-delivery';
import { alertSettingsRow } from './alert-settings-row';
import { ChatAlertsService } from './chat-alerts.service';
import { alertRecipients, PlatformAlertsService } from './platform-alerts.service';

const TEST_TEXT = 'Prueba de TrasterOS: los avisos del panel admin llegan por aquí.';

/** Tabla de canales, horas de silencio y estado de cada canal. */
@Injectable()
export class AlertCenterService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly push: SuperAdminPushService,
  ) {}

  async getDelivery(): Promise<AdminAlertDeliveryDto> {
    const r = await alertSettingsRow(this.admin);
    return {
      channelsOff: parseAlertChannelsOff(r.channelsOff),
      quietEnabled: r.quietEnabled,
      quietStart: r.quietStart,
      quietEnd: r.quietEnd,
      reminderHours: r.reminderHours,
      resolvedNotices: r.resolvedNoticesEnabled,
      businessInstant: r.businessInstantEnabled,
    };
  }

  async updateDelivery(input: UpdateAdminAlertDeliveryInput): Promise<AdminAlertDeliveryDto> {
    const r = await alertSettingsRow(this.admin);
    await this.admin.platformAlertSettings.update({
      where: { id: r.id },
      data: {
        ...(input.channelsOff !== undefined
          ? { channelsOff: { ...parseAlertChannelsOff(input.channelsOff) } }
          : {}),
        ...(input.quietEnabled !== undefined ? { quietEnabled: input.quietEnabled } : {}),
        ...(input.quietStart !== undefined ? { quietStart: input.quietStart } : {}),
        ...(input.quietEnd !== undefined ? { quietEnd: input.quietEnd } : {}),
        ...(input.reminderHours !== undefined ? { reminderHours: input.reminderHours } : {}),
        ...(input.resolvedNotices !== undefined
          ? { resolvedNoticesEnabled: input.resolvedNotices }
          : {}),
        ...(input.businessInstant !== undefined
          ? {
              businessInstantEnabled: input.businessInstant,
              // Al encenderlo, los contracargos de antes no se mandan.
              ...(input.businessInstant && !r.businessInstantEnabled
                ? { businessInstantSince: new Date() }
                : {}),
            }
          : {}),
      },
    });
    return this.getDelivery();
  }

  /** Cada dirección de correo, cada chat y el móvil, con su último envío. */
  async channels(): Promise<AdminAlertChannelStatusDto[]> {
    const [settings, chat, devices] = await Promise.all([
      alertSettingsRow(this.admin),
      this.chat.getSettings(),
      this.admin.superAdminPushSubscription.count({
        where: { superAdmin: { isActive: true, role: { not: 'sales' } } },
      }),
    ]);
    const emails = alertRecipients(settings.alertEmail ?? '');
    const rows = await Promise.all(
      emails.map(async (email) => {
        const blocked = await this.admin.emailSuppression.findFirst({
          where: { email, tenantId: null, scope: 'all' },
          select: { reason: true },
        });
        return this.status(`email:${email}`, 'email', email, true, email, blocked?.reason ?? null);
      }),
    );
    if (emails.length === 0) {
      rows.push(await this.status('email', 'email', 'Email (sin direcciones)', false));
    }
    return [
      ...rows,
      await this.status('telegram', 'telegram', 'Telegram', chat.telegramConfigured),
      await this.status('slack', 'slack', 'Slack', chat.slackConfigured),
      await this.status(
        'push',
        'push',
        devices === 1 ? 'Móvil (1 dispositivo)' : `Móvil (${devices} dispositivos)`,
        devices > 0,
      ),
    ];
  }

  private async status(
    key: string,
    channel: AdminAlertChannel,
    label: string,
    configured: boolean,
    target?: string,
    blocked: string | null = null,
  ): Promise<AdminAlertChannelStatusDto> {
    const last = (ok: boolean) =>
      this.admin.platformAlertLog.findFirst({
        where: { channel, ok, ...(target ? { target } : {}) },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, error: true },
      });
    const [good, bad] = await Promise.all([last(true), last(false)]);
    return {
      key,
      channel,
      label,
      configured,
      blocked,
      lastOkAt: good?.createdAt.toISOString() ?? null,
      lastFailAt: bad?.createdAt.toISOString() ?? null,
      lastError: bad?.error ?? null,
      failing: configured && !!bad && (!good || bad.createdAt > good.createdAt),
    };
  }

  /** Una prueba por cada canal configurado, diciendo cuál ha llegado. */
  async testAll(): Promise<AdminAlertChannelTestDto[]> {
    const settings = await alertSettingsRow(this.admin);
    const results: AdminAlertChannelTestDto[] = [];
    const subject = '[TrasterOS] Prueba de los avisos';
    for (const email of alertRecipients(settings.alertEmail ?? '')) {
      const delivered = await this.platformAlerts.emailAdmins({
        kind: 'test',
        subject,
        html: `<p>${TEST_TEXT}</p>`,
        text: TEST_TEXT,
        to: [email],
      });
      const failure = delivered
        ? null
        : await this.admin.platformAlertLog.findFirst({
            where: { channel: 'email', target: email, ok: false },
            orderBy: { createdAt: 'desc' },
            select: { error: true },
          });
      results.push({
        key: `email:${email}`,
        channel: 'email',
        label: email,
        ok: delivered > 0,
        error: failure?.error ?? null,
      });
    }
    const chat = await this.chat.send(`✅ ${TEST_TEXT}`, 'test');
    for (const [channel, label, error] of [
      ['telegram', 'Telegram', chat.telegramError],
      ['slack', 'Slack', chat.slackError],
    ] as const) {
      if (chat[channel] === 'off') continue;
      results.push({
        key: channel,
        channel,
        label,
        ok: chat[channel] === 'sent',
        error: error ?? null,
      });
    }
    const push = await this.push.sendTest(manualAlert()?.authorName ?? null);
    if (push.devices > 0) {
      results.push({
        key: 'push',
        channel: 'push',
        label: 'Móvil',
        ok: push.sent > 0,
        error: push.sent > 0 ? null : 'Ningún dispositivo ha aceptado el aviso.',
      });
    }
    return results;
  }
}
