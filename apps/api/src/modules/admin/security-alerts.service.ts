import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  ADMIN_FAILURE_EVENT_TYPES,
  EMAIL_FAILURE_EVENT_TYPES,
  IP_FAILURE_EVENT_TYPES,
} from '../security-events/security-events.service';

import { claimAlert } from './alert-state';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type { Env } from '../../config/env.schema';

/** Tipo de identificador agregado en el scan. */
type AlertKind = 'email' | 'ip' | 'reuse';

interface AlertArgs {
  kind: AlertKind;
  identifier: string;
  count: number;
  windowMin: number;
  cooldownMin: number;
}

interface Alert extends AlertArgs {
  /** Los intentos iban contra el panel admin. */
  againstPanel: boolean;
}

/** Cuántos emails o IP se nombran en un aviso que agrupa varios. */
const LISTED = 5;

/**
 * Detecta intentos de fuerza bruta agregando los `security_events` recientes y
 * avisa al super admin por todos sus canales: notificación del panel (y push),
 * los emails de Alertas al admin y Telegram/Slack. `SECURITY_ALERT_EMAIL` solo
 * se usa si en Alertas no hay ningún email.
 *
 * Se ejecuta periódicamente (`SecurityAlertsCron`) o bajo demanda con
 * `POST /admin/security-alerts/scan`. Cada email/IP se avisa una vez por ventana
 * (`security_alert_states`): no se repite entre réplicas ni al reiniciar. Todo
 * lo que aparece en una pasada va en **un solo aviso**: un barrido con muchos
 * emails no se convierte en decenas de correos.
 */
@Injectable()
export class SecurityAlertsService {
  private readonly logger = new Logger(SecurityAlertsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly chat: ChatAlertsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Escanea los eventos de la ventana y avisa de los email/IP que superen el
   * umbral. Devuelve cuántos son (sin los ya avisados).
   */
  async scanAndAlert(): Promise<{ alertsSent: number }> {
    const threshold = this.config.get('SECURITY_BRUTE_FORCE_THRESHOLD', { infer: true });
    const windowMin = this.config.get('SECURITY_BRUTE_FORCE_WINDOW_MINUTES', { infer: true });
    const cutoff = new Date(Date.now() - windowMin * 60_000);

    const emailGroups = await this.admin.securityEvent.groupBy({
      by: ['emailAttempted'],
      where: {
        occurredAt: { gte: cutoff },
        eventType: { in: [...EMAIL_FAILURE_EVENT_TYPES] },
        emailAttempted: { not: null },
      },
      _count: { _all: true },
      having: { emailAttempted: { _count: { gte: threshold } } },
    });

    // Por IP también cuenta el tenant inexistente: indica un barrido de slugs.
    const ipGroups = await this.admin.securityEvent.groupBy({
      by: ['ipAddress'],
      where: {
        occurredAt: { gte: cutoff },
        eventType: { in: [...IP_FAILURE_EVENT_TYPES] },
        ipAddress: { not: null },
      },
      _count: { _all: true },
      having: { ipAddress: { _count: { gte: threshold } } },
    });

    // Una sola sesión reutilizada ya es grave: no espera al umbral.
    const reuseGroups = await this.admin.securityEvent.groupBy({
      by: ['emailAttempted'],
      where: {
        occurredAt: { gte: cutoff },
        eventType: 'refresh_token_reuse',
        emailAttempted: { not: null },
      },
      _count: { _all: true },
    });

    const settings = await this.admin.platformSecuritySettings.findFirst();
    // Repetir antes de que pase la ventana sería avisar de la misma ráfaga.
    const cooldownMin = Math.max(settings?.alertCooldownMinutes ?? 60, windowMin);
    const candidates: Array<Omit<AlertArgs, 'windowMin' | 'cooldownMin'>> = [
      ...reuseGroups.flatMap((g) =>
        g.emailAttempted
          ? [{ kind: 'reuse' as const, identifier: g.emailAttempted, count: g._count._all }]
          : [],
      ),
      ...emailGroups.flatMap((g) =>
        g.emailAttempted
          ? [{ kind: 'email' as const, identifier: g.emailAttempted, count: g._count._all }]
          : [],
      ),
      ...ipGroups.flatMap((g) =>
        g.ipAddress ? [{ kind: 'ip' as const, identifier: g.ipAddress, count: g._count._all }] : [],
      ),
    ];

    const alerts: Alert[] = [];
    for (const candidate of candidates) {
      const args = { ...candidate, windowMin, cooldownMin };
      if (!(await this.claim(args))) {
        this.logger.debug(`Alerta ya enviada en esta ventana: ${args.kind}=${args.identifier}`);
        continue;
      }
      alerts.push({ ...args, againstPanel: await this.touchesAdminPanel(args) });
      this.logger.warn(
        `Alerta de fuerza bruta: ${args.kind}=${args.identifier} count=${args.count}`,
      );
    }

    const [first] = alerts;
    if (first) {
      await (alerts.length === 1 ? this.alertOne(first) : this.alertMany(alerts, windowMin));
    }
    return { alertsSent: alerts.length };
  }

  /** Reserva el aviso de este email/IP para la ventana: solo lo gana una réplica. */
  private async claim(args: AlertArgs): Promise<boolean> {
    return claimAlert(this.admin, args.kind, args.identifier, args.cooldownMin);
  }

  private async alertOne(alert: Alert): Promise<void> {
    const target = alert.againstPanel ? ' en el panel admin' : '';
    const title =
      alert.kind === 'reuse'
        ? 'Sesión reutilizada: posible robo de sesión'
        : `Posible ataque de fuerza bruta${target}`;
    const detail = describeAlert(alert);
    await this.notifyPanel(title, detail);
    await this.sendEmail(alert, target);
    await this.sendChat(title, detail);
  }

  private async alertMany(alerts: Alert[], windowMin: number): Promise<void> {
    const againstPanel = alerts.some((a) => a.againstPanel);
    const title = `${alerts.length} alertas de seguridad${againstPanel ? ' (también en el panel admin)' : ''}`;
    const lines = alerts.slice(0, LISTED).map(describeAlert);
    if (alerts.length > LISTED) lines.push(`… y ${alerts.length - LISTED} más`);
    const detail = lines.join('\n');
    await this.notifyPanel(title, detail);
    const url = this.dashboardUrl();
    await this.email({
      subject: `[TrasterOS] Posible brute-force: ${alerts.length} alertas en ${windowMin}min`,
      html: [
        '<!DOCTYPE html>',
        '<html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;">',
        `<h2 style="color:#b91c1c;">${escapeHtml(title)}</h2>`,
        `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`,
        `<p>Revisa el panel de seguridad: <a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
        '</body></html>',
      ].join('\n'),
      text: [title, '', ...lines, '', `Revisa el panel: ${url}`].join('\n'),
    });
    await this.sendChat(title, detail);
  }

  private async sendChat(title: string, detail: string): Promise<void> {
    await this.chat
      .send(`🚨 ${title}\n${detail}\n${this.dashboardUrl()}`, 'security')
      .catch((err: unknown) => {
        this.logger.warn(`Aviso de seguridad por chat: ${(err as Error).message}`);
      });
  }

  private dashboardUrl(): string {
    return this.chat.panelUrl('/admin/security-events');
  }

  private async touchesAdminPanel(args: AlertArgs): Promise<boolean> {
    const count = await this.admin.securityEvent.count({
      where: {
        occurredAt: { gte: new Date(Date.now() - args.windowMin * 60_000) },
        eventType: { in: [...ADMIN_FAILURE_EVENT_TYPES] },
        ...(args.kind === 'ip'
          ? { ipAddress: args.identifier }
          : { emailAttempted: args.identifier }),
      },
    });
    return count > 0;
  }

  /** Notificación del panel: de aquí sale también el push a los super admins. */
  private async notifyPanel(title: string, body: string): Promise<void> {
    try {
      await this.admin.superAdminNotification.create({
        data: { type: 'security.brute_force', title, body, link: '/admin/security-events' },
      });
    } catch (err) {
      this.logger.warn(`Aviso de seguridad en el panel: ${(err as Error).message}`);
    }
  }

  private async sendEmail(args: AlertArgs, target: string): Promise<void> {
    const kindLabel = args.kind === 'ip' ? 'IP' : 'EMAIL';
    const subject = `[TrasterOS] Posible brute-force: ${args.kind}=${args.identifier} (${args.count} en ${args.windowMin}min)${target}`;
    const dashboardUrl = this.dashboardUrl();

    const html = [
      '<!DOCTYPE html>',
      '<html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;">',
      `<h2 style="color:#b91c1c;">Alerta de seguridad: posible fuerza bruta${target}</h2>`,
      `<p>Se han detectado <strong>${args.count}</strong> intentos de acceso fallidos en los últimos <strong>${args.windowMin} minutos</strong> desde:</p>`,
      '<ul>',
      `<li><strong>${kindLabel}</strong>: <code>${escapeHtml(args.identifier)}</code></li>`,
      `<li><strong>Fallos</strong>: ${args.count}</li>`,
      `<li><strong>Ventana</strong>: ${args.windowMin} minutos</li>`,
      '</ul>',
      `<p>Revisa el panel de seguridad: <a href="${dashboardUrl}">${dashboardUrl}</a></p>`,
      '<p style="color:#6b7280;font-size:12px;">Correo automático. El mismo email o IP se avisa una vez por ventana.</p>',
      '</body></html>',
    ].join('\n');

    const text = [
      `Alerta de seguridad: posible fuerza bruta${target}`,
      '',
      `Se han detectado ${args.count} intentos de acceso fallidos en los últimos ${args.windowMin} minutos.`,
      `${kindLabel}: ${args.identifier}`,
      '',
      `Revisa el panel: ${dashboardUrl}`,
    ].join('\n');

    await this.email({ subject, html, text });
  }

  private async email(mail: { subject: string; html: string; text: string }): Promise<void> {
    try {
      await this.platformAlerts.emailAdmins({
        kind: 'security',
        ...mail,
        fallbackTo: this.config.get('SECURITY_ALERT_EMAIL', { infer: true }),
      });
    } catch (err) {
      this.logger.warn(`Aviso de seguridad por correo: ${(err as Error).message}`);
    }
  }

  /** Olvida las alertas ya lanzadas. Útil para tests. */
  async resetDedup(): Promise<void> {
    await this.admin.securityAlertState.deleteMany({});
  }
}

function describeAlert(a: Alert): string {
  return a.kind === 'reuse'
    ? `Se ha reutilizado una sesión ya renovada de ${a.identifier}. Se han cerrado sus sesiones.`
    : `${a.count} intentos fallidos en ${a.windowMin} min desde ${a.kind === 'ip' ? 'la IP' : 'el email'} ${a.identifier}`;
}

/** Escapado mínimo HTML para no romper el layout con identifiers raros. */
function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
