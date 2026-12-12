import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PrismaAdminService } from '../database/prisma-admin.service';
import {
  ADMIN_FAILURE_EVENT_TYPES,
  EMAIL_FAILURE_EVENT_TYPES,
  SecurityEventsService,
  type SecuritySignal,
} from '../security-events/security-events.service';

import { claimAlert } from './alert-state';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';
import { type AutoBlockedIp, SecurityAutoBlockService } from './security-auto-block.service';

import type { Env } from '../../config/env.schema';

/** Tipo de identificador agregado en el scan. */
type AlertKind = SecuritySignal['kind'];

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
 * se usa si en Alertas no hay ningún email y, sin ninguno de los dos, se
 * escribe a los superadmins.
 *
 * Se ejecuta periódicamente (`SecurityAlertsCron`) o bajo demanda con
 * `POST /admin/security-alerts/scan`. Cada email/IP se avisa una vez por ventana
 * (`security_alert_states`): no se repite entre réplicas ni al reiniciar. Lo
 * que ya está bloqueado no se avisa. Todo lo que aparece en una pasada va en
 * **un solo aviso**: un barrido con muchos emails no se convierte en decenas de
 * correos.
 */
@Injectable()
export class SecurityAlertsService {
  private readonly logger = new Logger(SecurityAlertsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly chat: ChatAlertsService,
    private readonly config: ConfigService<Env, true>,
    private readonly events: SecurityEventsService,
    private readonly autoBlock: SecurityAutoBlockService,
  ) {}

  /**
   * Escanea los eventos de la ventana y avisa de los email/IP que superen el
   * umbral. Devuelve cuántos son (sin los ya avisados).
   */
  async scanAndAlert(): Promise<{ alertsSent: number }> {
    const threshold = this.config.get('SECURITY_BRUTE_FORCE_THRESHOLD', { infer: true });
    const windowMin = this.config.get('SECURITY_BRUTE_FORCE_WINDOW_MINUTES', { infer: true });
    // Antes que las alertas: lo que se bloquea solo ya no se avisa como ataque
    // en marcha, sino como bloqueado (con cómo deshacerlo).
    const blockedNow = await this.autoBlock.run().catch((err: unknown) => {
      this.logger.error(`Bloqueo automático: ${(err as Error).message}`);
      return [];
    });
    if (blockedNow.length > 0) await this.alertAutoBlocked(blockedNow);
    const signals = await this.events.activeSignals(threshold, windowMin);

    const settings = await this.admin.platformSecuritySettings.findFirst();
    // Repetir antes de que pase la ventana sería avisar de la misma ráfaga.
    const cooldownMin = Math.max(settings?.alertCooldownMinutes ?? 60, windowMin);

    const alerts: Alert[] = [];
    for (const { kind, identifier, count, blocked } of signals) {
      if (blocked) continue;
      const args = { kind, identifier, count, windowMin, cooldownMin };
      if (!(await this.claim(args))) {
        this.logger.debug(`Alerta ya enviada en esta ventana: ${kind}=${identifier}`);
        continue;
      }
      // Mismo ataque que la IP recién bloqueada: ya va en ese aviso.
      if (kind === 'email' && (await this.coveredByAutoBlock(args, blockedNow, threshold))) {
        continue;
      }
      alerts.push({ ...args, againstPanel: await this.touchesAdminPanel(args) });
      this.logger.warn(`Alerta de seguridad: ${kind}=${identifier} count=${count}`);
    }

    const [first] = alerts;
    if (first) {
      await (alerts.length === 1 ? this.alertOne(first) : this.alertMany(alerts));
    }
    return { alertsSent: alerts.length };
  }

  /** Sin los fallos de las IP que se acaban de bloquear, el email no llega al umbral. */
  private async coveredByAutoBlock(
    args: AlertArgs,
    blocked: AutoBlockedIp[],
    threshold: number,
  ): Promise<boolean> {
    if (blocked.length === 0) return false;
    const elsewhere = await this.admin.securityEvent.count({
      where: {
        occurredAt: { gte: new Date(Date.now() - args.windowMin * 60_000) },
        eventType: { in: [...EMAIL_FAILURE_EVENT_TYPES] },
        emailAttempted: args.identifier,
        OR: [{ ipAddress: null }, { ipAddress: { notIn: blocked.map((b) => b.ip) } }],
      },
    });
    return elsewhere < threshold;
  }

  /** Reserva el aviso de este email/IP para la ventana: solo lo gana una réplica. */
  private async claim(args: AlertArgs): Promise<boolean> {
    return claimAlert(this.admin, args.kind, args.identifier, args.cooldownMin);
  }

  private async alertOne(alert: Alert): Promise<void> {
    const target = alert.againstPanel ? ' en el panel admin' : '';
    const title = singleTitle(alert) ?? `Posible ataque de fuerza bruta${target}`;
    const detail = describeAlert(alert);
    const path = eventsPath(alert);
    await this.notifyPanel(title, detail, path);
    // El asunto dice de quién se trata, para saberlo sin abrir el correo.
    const subject =
      alert.kind === 'email' || alert.kind === 'ip'
        ? `${title}: ${alert.kind}=${alert.identifier} (${alert.count} en ${alert.windowMin} min)`
        : `${title}: ${alert.identifier}`;
    await this.sendEmail(title, [detail], path, subject);
    await this.sendChat(title, detail, path);
  }

  private async alertMany(alerts: Alert[]): Promise<void> {
    const againstPanel = alerts.some((a) => a.againstPanel);
    const serious = alerts.some((a) => a.kind === 'reuse' || a.kind === 'recovered');
    const title = [
      `${alerts.length} alertas de seguridad`,
      serious ? ', con una sesión sospechosa' : '',
      againstPanel ? ' (también en el panel admin)' : '',
    ].join('');
    // Lo de las sesiones primero: es lo que no puede quedarse en «… y 3 más».
    const lines = alerts.slice(0, LISTED).map(describeAlert);
    if (alerts.length > LISTED) lines.push(`… y ${alerts.length - LISTED} más`);
    // Agrupados: cada email o IP en una fila, con su botón de bloquear.
    const by = alerts.every((a) => a.kind === 'email') ? 'email' : 'ip';
    const path = `/admin/security-events?vista=${by}`;
    await this.notifyPanel(title, lines.join('\n'), path);
    await this.sendEmail(title, lines, path, `${title} en ${alerts[0]!.windowMin} min`);
    await this.sendChat(title, lines.join('\n'), path);
  }

  private async alertAutoBlocked(blocked: AutoBlockedIp[]): Promise<void> {
    const title =
      blocked.length === 1
        ? `IP bloqueada automáticamente: ${blocked[0]!.ip}`
        : `${blocked.length} IP bloqueadas automáticamente`;
    const lines = blocked
      .slice(0, LISTED)
      .map((b) => `${b.ip}: ${b.count} fallos. Bloqueada ${b.hours} h.`);
    if (blocked.length > LISTED) lines.push(`… y ${blocked.length - LISTED} más`);
    lines.push('Si era alguien de confianza, pulsa «Deshacer» en Seguridad → Bloqueos.');
    const path = '/admin/security-dashboard#bloqueos';
    await this.notifyPanel(title, lines.join('\n'), path);
    await this.sendEmail(title, lines, path, title);
    await this.sendChat(title, lines.join('\n'), path);
  }

  private async sendChat(title: string, detail: string, path: string): Promise<void> {
    await this.chat
      .send(`🚨 ${title}\n${detail}\n${this.chat.panelUrl(path)}`, 'security')
      .catch((err: unknown) => {
        this.logger.warn(`Aviso de seguridad por chat: ${(err as Error).message}`);
      });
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
  private async notifyPanel(title: string, body: string, link: string): Promise<void> {
    try {
      await this.admin.superAdminNotification.create({
        data: { type: 'security.brute_force', title, body, link },
      });
    } catch (err) {
      this.logger.warn(`Aviso de seguridad en el panel: ${(err as Error).message}`);
    }
  }

  private async sendEmail(
    title: string,
    lines: string[],
    path: string,
    subject: string,
  ): Promise<void> {
    const url = this.chat.panelUrl(path);
    try {
      await this.platformAlerts.emailAdmins({
        kind: 'security',
        subject: `[TrasterOS] ${subject}`,
        html: [
          '<!DOCTYPE html>',
          '<html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;">',
          `<h2 style="color:#b91c1c;">${escapeHtml(title)}</h2>`,
          `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`,
          `<p>Revísalo en el panel: <a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
          '<p style="color:#6b7280;font-size:12px;">Correo automático. El mismo email o IP se avisa una vez por ventana.</p>',
          '</body></html>',
        ].join('\n'),
        text: [title, '', ...lines, '', `Revisa el panel: ${url}`].join('\n'),
        fallbackTo: this.config.get('SECURITY_ALERT_EMAIL', { infer: true }),
        fallbackToSuperadmins: true,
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

function singleTitle(a: Alert): string | null {
  if (a.kind === 'reuse') return 'Sesión reutilizada: posible robo de sesión';
  if (a.kind === 'recovered') return 'Sesión del panel admin recuperada';
  return null;
}

/** La lista de eventos ya filtrada por lo que ha saltado, para bloquear desde allí. */
function eventsPath(a: Alert): string {
  const key = a.kind === 'ip' ? 'ip' : 'email';
  return `/admin/security-events?${key}=${encodeURIComponent(a.identifier)}`;
}

function describeAlert(a: Alert): string {
  if (a.kind === 'reuse') {
    return `Se ha reutilizado una sesión ya renovada de ${a.identifier}. Se han cerrado sus sesiones.`;
  }
  if (a.kind === 'recovered') {
    return `Se ha emitido una sesión nueva de ${a.identifier} con un token ya renovado. Si no has perdido la conexión, cierra tus sesiones y cambia la contraseña.`;
  }
  return `${a.count} intentos fallidos en ${a.windowMin} min desde ${a.kind === 'ip' ? 'la IP' : 'el email'} ${a.identifier}`;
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
