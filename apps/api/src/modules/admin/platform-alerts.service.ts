import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  escapeMarkdownText,
  isAlertChannelOn,
  pluralEs,
  renderAdminEmail,
} from '@storageos/shared';

import { formatDateLong, formatEurGrouped, todayInTimezone } from '../../common/format';
import { computeDues, DUE_SUBSCRIPTION_INCLUDE } from '../billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';

import { decideDelivery, holdAlert, loadDeliveryPrefs, manualAlert } from './alert-delivery';
import { alertSettingsRow } from './alert-settings-row';
import { previousSnapshot, saveSnapshot } from './alert-snapshots';
import { PlatformAlertLogService } from './platform-alert-log.service';

import type { Env } from '../../config/env.schema';
import type {
  PlatformAlertRunResultDto,
  PlatformAlertSettingsDto,
  UpdatePlatformAlertSettingsInput,
} from '@storageos/shared';

interface PastDueTenant {
  id: string;
  name: string;
  slug: string;
  owed: number;
  /** Días desde la primera cuota sin pagar. */
  days: number;
}

/** Lo que dijo el aviso diario, para señalar al día siguiente lo nuevo. */
interface DailySnapshot {
  pastDue: string[];
  trials: string[];
  totalOwed: number;
}

/**
 * Alertas proactivas de plataforma: el super admin recibe un digest por email
 * con los tenants con el pago pendiente y los trials que expiran pronto, para
 * actuar a tiempo (retención/cobro). Config en `platform_alert_settings`
 * (fila única). El gasto de IA tiene su propio aviso (`AiSpendWatchService`).
 */
@Injectable()
export class PlatformAlertsService {
  private readonly logger = new Logger(PlatformAlertsService.name);

  private readonly webBase: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly log: PlatformAlertLogService,
    config: ConfigService<Env, true>,
  ) {
    this.webBase = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  /** Devuelve la config (fila única); la crea con defaults si no existe. */
  async getSettings(): Promise<PlatformAlertSettingsDto> {
    return this.toDto(await alertSettingsRow(this.admin));
  }

  async updateSettings(input: UpdatePlatformAlertSettingsInput): Promise<PlatformAlertSettingsDto> {
    const current = await alertSettingsRow(this.admin);
    const data = {
      enabled: input.enabled,
      alertEmail: input.alertEmail ? alertRecipients(input.alertEmail).join(', ') : null,
      notifyPastDue: input.notifyPastDue,
      notifyTrialExpiring: input.notifyTrialExpiring,
      trialExpiringDays: input.trialExpiringDays,
      // Solo se tocan si vienen en el input (sección de lifecycle independiente).
      ...(input.lifecycleEnabled !== undefined ? { lifecycleEnabled: input.lifecycleEnabled } : {}),
      ...(input.sendWelcome !== undefined ? { sendWelcome: input.sendWelcome } : {}),
      ...(input.sendTrialReminders !== undefined
        ? { sendTrialReminders: input.sendTrialReminders }
        : {}),
      ...(input.sendPastDue !== undefined ? { sendPastDue: input.sendPastDue } : {}),
      ...(input.sendActivation !== undefined ? { sendActivation: input.sendActivation } : {}),
      ...(input.weeklyDigestEnabled !== undefined
        ? { weeklyDigestEnabled: input.weeklyDigestEnabled }
        : {}),
      ...(input.instantAlertsEnabled !== undefined
        ? { instantAlertsEnabled: input.instantAlertsEnabled }
        : {}),
      ...(input.dailyHour !== undefined ? { dailyHour: input.dailyHour } : {}),
      ...(input.chatContactEnabled !== undefined
        ? { chatContactEnabled: input.chatContactEnabled }
        : {}),
    };
    const row = await this.admin.platformAlertSettings.update({ where: { id: current.id }, data });
    return this.toDto(row);
  }

  /**
   * Manda un aviso a cada email de las alertas (por el servicio común: queda en
   * «Correos enviados» y respeta los bloqueos) y lo anota en el historial.
   * Devuelve a cuántos llegó y a cuántos se intentó.
   */
  async emailAdmins(args: {
    kind: string;
    subject: string;
    html: string;
    text: string;
    /** A quién escribir si en Alertas no hay ningún email. */
    fallbackTo?: string | undefined;
    /**
     * Sin ningún email (ni `fallbackTo`), escribe a los super admins activos con
     * rol `superadmin`: para lo que no puede quedarse sin leer.
     */
    fallbackToSuperadmins?: boolean;
    /** Solo a estas direcciones (la prueba de los canales). */
    to?: string[];
  }): Promise<number> {
    const row = await this.admin.platformAlertSettings.findFirst();
    let recipients = args.to ?? alertRecipients(row?.alertEmail ?? '');
    if (recipients.length === 0 && args.fallbackTo) recipients = [args.fallbackTo];
    if (recipients.length === 0 && args.fallbackToSuperadmins) {
      const admins = await this.admin.superAdmin.findMany({
        where: { isActive: true, role: 'superadmin' },
        select: { email: true },
      });
      recipients = alertRecipients(admins.map((a) => a.email).join(','));
    }
    if (recipients.length === 0) return 0;
    const decision = decideDelivery(await loadDeliveryPrefs(this.admin), args.kind, 'email');
    if (decision.action === 'off') return 0;
    if (decision.action === 'hold') {
      // Cuenta como entregado: sale solo cuando terminen las horas de silencio.
      const { kind, subject, html, text, fallbackTo, fallbackToSuperadmins } = args;
      await holdAlert(
        this.admin,
        'email',
        kind,
        {
          subject,
          html,
          text,
          ...(fallbackTo ? { fallbackTo } : {}),
          ...(fallbackToSuperadmins ? { fallbackToSuperadmins } : {}),
        },
        decision.releaseAt,
      );
      return recipients.length;
    }
    let ok = 0;
    for (const to of recipients) {
      try {
        const res = await this.email.sendRendered({
          to,
          kind: 'admin_alert',
          // Avisos al administrador: no se atribuyen al tenant del destinatario.
          aboutTenantId: null,
          subject: args.subject,
          html: args.html,
          text: args.text,
        });
        if (!res.suppressed) ok += 1;
        await this.log.record({
          channel: 'email',
          kind: args.kind,
          ok: !res.suppressed,
          summary: `${args.subject} → ${to}`,
          error: res.suppressed ?? null,
          target: to,
        });
      } catch (err) {
        await this.log.record({
          channel: 'email',
          kind: args.kind,
          ok: false,
          summary: `${args.subject} → ${to}`,
          error: err instanceof Error ? err.message : String(err),
          target: to,
        });
      }
    }
    return ok;
  }

  /**
   * Evalúa las señales y, si las alertas están activas y hay algo que reportar,
   * envía el digest al `alertEmail`. Idempotente respecto al estado (lo puede
   * disparar el cron diario o el botón «Evaluar ahora»).
   */
  async evaluateAndNotify(): Promise<PlatformAlertRunResultDto> {
    const settings = await this.getSettings();
    const { channelsOff } = await loadDeliveryPrefs(this.admin);
    const unchecked = !manualAlert() && !isAlertChannelOn(channelsOff, 'daily', 'email');
    if (!settings.enabled || !settings.alertEmail || unchecked) {
      return { sent: false, pastDue: 0, trialExpiring: 0, reason: 'disabled_or_no_email' };
    }
    const now = new Date();
    const trialLimit = new Date(now.getTime() + settings.trialExpiringDays * 24 * 60 * 60 * 1000);

    // Como «Hoy» y «En riesgo»: ni exentos ni suspendidos o dados de baja.
    const [pastDue, trialExpiring] = await Promise.all([
      settings.notifyPastDue ? this.pastDueTenants(now) : Promise.resolve([]),
      settings.notifyTrialExpiring
        ? this.admin.tenant.findMany({
            where: {
              deletedAt: null,
              billingExempt: false,
              status: 'trial',
              trialEndsAt: { gte: now, lte: trialLimit },
            },
            select: { id: true, name: true, slug: true, trialEndsAt: true },
            orderBy: { trialEndsAt: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const day = todayInTimezone('Europe/Madrid', now);
    const previous = await previousSnapshot<DailySnapshot>(this.admin, 'daily_email', day);
    const current: DailySnapshot = {
      pastDue: pastDue.map((t) => t.id),
      trials: trialExpiring.map((t) => t.id),
      totalOwed: Math.round(pastDue.reduce((sum, t) => sum + t.owed, 0) * 100) / 100,
    };
    const remember = () => saveSnapshot(this.admin, 'daily_email', day, { ...current });

    if (pastDue.length === 0 && trialExpiring.length === 0) {
      await remember();
      return { sent: false, pastDue: 0, trialExpiring: 0, reason: 'no_signals' };
    }

    const counts = { pastDue: pastDue.length, trialExpiring: trialExpiring.length };
    const subject = [
      ...(pastDue.length > 0
        ? [
            `${pluralEs(pastDue.length, 'pago pendiente', 'pagos pendientes')} (${formatEurGrouped(current.totalOwed)})`,
          ]
        : []),
      ...(trialExpiring.length > 0
        ? [pluralEs(trialExpiring.length, 'prueba por terminar', 'pruebas por terminar')]
        : []),
    ].join(', ');
    const { html, text } = this.renderDigest(pastDue, trialExpiring, current, previous);
    const delivered = await this.emailAdmins({
      kind: 'daily',
      subject: `[TrasterOS] Aviso diario: ${subject}`,
      html,
      text,
    });
    if (delivered === 0) return { sent: false, ...counts, reason: 'delivery_failed' };
    await remember();
    this.logger.log(
      `[platform-alerts] digest enviado a ${delivered} (pastDue=${counts.pastDue}, trialExpiring=${counts.trialExpiring})`,
    );
    return { sent: true, ...counts, reason: null };
  }

  /**
   * Quién debe la cuota, con la misma definición que «Hoy», «En riesgo» y Cobros
   * pendientes: incluye al de pago a mano con el periodo vencido aún sin marcar y
   * deja fuera lo que ya está en el banco. De más a menos deuda.
   */
  private async pastDueTenants(now: Date): Promise<PastDueTenant[]> {
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        tenant: {
          deletedAt: null,
          billingExempt: false,
          status: { notIn: ['cancelled', 'trial'] },
        },
        OR: [
          { status: 'past_due' },
          { status: 'active', billingMode: { not: 'stripe' }, currentPeriodEnd: { lt: now } },
        ],
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (subs.length === 0) return [];
    const { dues } = await computeDues(this.admin, subs, now);
    const owing = subs.flatMap((s) => {
      const overdue = dues.get(s.tenantId)?.overdue;
      const owed = overdue?.pendingAmount ?? 0;
      return owed > 0 ? [{ id: s.tenantId, owed, days: overdue?.days ?? 0 }] : [];
    });
    if (owing.length === 0) return [];
    const tenants = await this.admin.tenant.findMany({
      where: { id: { in: owing.map((o) => o.id) } },
      select: { id: true, name: true, slug: true },
    });
    const byId = new Map(tenants.map((t) => [t.id, t]));
    return owing
      .sort((a, b) => b.owed - a.owed)
      .flatMap((o) => {
        const t = byId.get(o.id);
        return t ? [{ ...t, owed: o.owed, days: o.days }] : [];
      });
  }

  /**
   * Markdown para `renderAdminEmail`. El nombre y el identificador los elige el
   * tenant: van escapados (sin saltos de línea, enlaces ni formato).
   */
  private renderDigest(
    pastDue: PastDueTenant[],
    trialExpiring: { id: string; name: string; slug: string; trialEndsAt: Date | null }[],
    current: DailySnapshot,
    previous: { day: Date; data: DailySnapshot } | null,
  ): { html: string; text: string } {
    // Sin un aviso anterior no se marca nada: todo sería «nuevo».
    const isNew = (before: string[] | undefined, id: string) =>
      before && !before.includes(id) ? '**Nuevo:** ' : '';
    const link = (t: { id: string; name: string; slug: string }) =>
      `[${escapeMarkdownText(t.name)}](${this.webBase}/admin/tenants/${t.id}) (${escapeMarkdownText(t.slug)})`;
    const lines: string[] = [];
    if (previous) {
      const before = previous.data;
      const fresh =
        current.pastDue.filter((id) => !before.pastDue.includes(id)).length +
        current.trials.filter((id) => !before.trials.includes(id)).length;
      const paid = before.pastDue.filter((id) => !current.pastDue.includes(id)).length;
      lines.push(
        `Desde el aviso del ${formatDateLong(previous.day)}: ${[
          fresh > 0 ? pluralEs(fresh, 'novedad', 'novedades') : 'sin novedades',
          ...(paid > 0
            ? [pluralEs(paid, 'tenant ha dejado de deber', 'tenants han dejado de deber')]
            : []),
        ].join(' y ')}.`,
        '',
      );
    }
    if (pastDue.length > 0) {
      const change = previous ? current.totalOwed - previous.data.totalOwed : 0;
      lines.push(
        '## Pagos pendientes',
        `Deuda total: **${formatEurGrouped(current.totalOwed)}**${
          Math.abs(change) >= 0.01
            ? ` (${change > 0 ? '+' : '−'}${formatEurGrouped(Math.abs(change))})`
            : ''
        }.`,
        '',
        ...pastDue.map(
          (t) =>
            `- ${isNew(previous?.data.pastDue, t.id)}${link(t)} — debe ${formatEurGrouped(t.owed)}${
              t.days > 0 ? `, desde hace ${pluralEs(t.days, 'día', 'días')}` : ''
            }`,
        ),
        '',
      );
    } else if (previous && previous.data.totalOwed > 0) {
      lines.push('No queda ningún pago pendiente.', '');
    }
    if (trialExpiring.length > 0) {
      lines.push(
        '## Pruebas que terminan pronto',
        ...trialExpiring.map(
          (t) =>
            `- ${isNew(previous?.data.trials, t.id)}${link(t)} — ${t.trialEndsAt ? formatDateLong(t.trialEndsAt) : '—'}`,
        ),
        '',
      );
    }
    lines.push(`[[boton: Abrir «Hoy» | ${this.webBase}/admin/today]]`);
    return renderAdminEmail(lines.join('\n'));
  }

  private toDto(row: {
    enabled: boolean;
    alertEmail: string | null;
    notifyPastDue: boolean;
    notifyTrialExpiring: boolean;
    trialExpiringDays: number;
    lifecycleEnabled: boolean;
    sendWelcome: boolean;
    sendTrialReminders: boolean;
    sendPastDue: boolean;
    sendActivation: boolean;
    weeklyDigestEnabled: boolean;
    instantAlertsEnabled: boolean;
    dailyHour: number;
    chatContactEnabled: boolean;
  }): PlatformAlertSettingsDto {
    return {
      enabled: row.enabled,
      alertEmail: row.alertEmail,
      notifyPastDue: row.notifyPastDue,
      notifyTrialExpiring: row.notifyTrialExpiring,
      trialExpiringDays: row.trialExpiringDays,
      lifecycleEnabled: row.lifecycleEnabled,
      sendWelcome: row.sendWelcome,
      sendTrialReminders: row.sendTrialReminders,
      sendPastDue: row.sendPastDue,
      sendActivation: row.sendActivation,
      weeklyDigestEnabled: row.weeklyDigestEnabled,
      instantAlertsEnabled: row.instantAlertsEnabled,
      dailyHour: row.dailyHour,
      chatContactEnabled: row.chatContactEnabled,
    };
  }
}

/** Los emails del campo de alertas (uno o varios separados por comas). */
export function alertRecipients(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}
