import { Injectable, Logger } from '@nestjs/common';
import { isAlertChannelOn, platformEmailShell } from '@storageos/shared';

import { formatEurGrouped as euro, todayInTimezone } from '../../common/format';
import {
  churnedBetween,
  loadPayerLifecycles,
  madridMonthIndex,
  monthIndexLongLabel,
  platformCashBetween,
} from '../../common/saas-metrics';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminBusinessService } from './admin-business.service';
import { AdminMetricsService } from './admin-metrics.service';
import { AdminTenantsService } from './admin-tenants.service';
import { loadDeliveryPrefs, manualAlert } from './alert-delivery';
import { previousSnapshot, saveSnapshot } from './alert-snapshots';
import { ChatAlertsService } from './chat-alerts.service';
import { MrrSnapshotService } from './mrr-snapshot.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type {
  AdminBusinessAlertDto,
  AdminBusinessGoalsDto,
  AdminWeeklyDigestResultDto,
} from '@storageos/shared';

const DAY_MS = 86_400_000;

/** Cómo estaban las cifras el lunes anterior. */
interface WeeklySnapshot {
  mrr: number;
  paying: number;
  pastDue: number;
  readOnly: number;
  trials: number;
  tickets: number;
}

/** Una cifra del resumen, con su cambio en la semana y dónde verla. */
interface Kpi {
  label: string;
  value: string;
  change?: string | null;
  path: string;
}

/** «+3», «−1», «sin cambios». */
function delta(
  now: number,
  before: number | undefined,
  format: (n: number) => string = String,
): string | null {
  if (before === undefined) return null;
  const diff = Math.round((now - before) * 100) / 100;
  if (diff === 0) return 'sin cambios';
  return `${diff > 0 ? '+' : '−'}${format(Math.abs(diff))}`;
}

/** Escapa texto interpolado en el HTML del email (nombres/slugs de tenant). */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Resumen semanal de KPIs por email al super admin: MRR y su variación, net new
 * MRR, churn del mes, ARPU, nuevos tenants, trials por convertir y tickets
 * abiertos — para que el fundador reciba los números sin entrar al panel.
 *
 * Reutiliza los KPIs ya calculados (`AdminMetricsService.getOverview` +
 * `MrrSnapshotService.getMovements`) y la config del singleton
 * `platform_alert_settings` (mismo destinatario `alertEmail`).
 */
@Injectable()
export class WeeklyDigestService {
  private readonly logger = new Logger(WeeklyDigestService.name);

  constructor(
    private readonly metrics: AdminMetricsService,
    private readonly mrr: MrrSnapshotService,
    private readonly tenants: AdminTenantsService,
    private readonly alerts: PlatformAlertsService,
    private readonly chat: ChatAlertsService,
    private readonly business: AdminBusinessService,
    private readonly admin: PrismaAdminService,
  ) {}

  /**
   * Envía el resumen semanal si está activo y hay un email destino. Lo disparan
   * el cron semanal (lunes 08:00) y el botón «Enviar ahora».
   */
  async sendWeeklyDigest(): Promise<AdminWeeklyDigestResultDto> {
    const settings = await this.alerts.getSettings();
    const { channelsOff } = await loadDeliveryPrefs(this.admin);
    // Lo desmarcado en la tabla de canales no cuenta (a mano sale igual).
    const checked = (channel: 'email' | 'telegram' | 'slack') =>
      !!manualAlert() || isAlertChannelOn(channelsOff, 'weekly', channel);
    const emailOn =
      settings.weeklyDigestEnabled && Boolean(settings.alertEmail) && checked('email');
    // También por Telegram/Slack si está activado en «Avisos por chat».
    const chatOn = (await this.chat.weeklyEnabled()) && (checked('telegram') || checked('slack'));
    if (!emailOn && !chatOn) {
      return { sent: false, reason: 'disabled_or_no_email' };
    }

    const [overview, movements, atRisk, business, goals] = await Promise.all([
      this.metrics.getOverview(),
      this.mrr.getMovements(2),
      this.tenants.getAtRisk(),
      this.business.businessAlerts().catch((err: unknown) => {
        this.logger.warn(`[weekly-digest] avisos de negocio: ${(err as Error).message}`);
        return null;
      }),
      this.business.getGoals().catch((err: unknown) => {
        this.logger.warn(`[weekly-digest] objetivos: ${(err as Error).message}`);
        return null;
      }),
    ]);

    // La primera semana, el mes que acaba de cerrar (el nuevo aún está a cero);
    // después, el mes en curso. Cada cifra dice de qué mes es.
    const now = new Date();
    const closed = todayInTimezone('Europe/Madrid', now).getUTCDate() <= 7;
    const movement = movements.months.at(closed ? -2 : -1) ?? null;
    const monthName = monthIndexLongLabel(madridMonthIndex(now) - (closed ? 1 : 0));
    const today = todayInTimezone('Europe/Madrid', now);
    // La foto de la semana anterior (no la de un envío a mano de ayer).
    const previous = await previousSnapshot<WeeklySnapshot>(
      this.admin,
      'weekly',
      new Date(today.getTime() - 4 * DAY_MS),
    );
    const snapshot: WeeklySnapshot = {
      mrr: overview.mrr.total,
      paying: overview.payingTenants,
      pastDue: overview.tenants.pastDue,
      readOnly: overview.tenants.readOnly,
      trials: overview.tenants.trial,
      tickets: overview.openSupportTickets,
    };
    const { html, text } = this.render(
      overview,
      movement,
      closed ? monthName : `${monthName}, en curso`,
      atRisk,
      business?.alerts ?? null,
      previous?.data ?? null,
      await this.weekFlows(now),
      goals,
    );

    let emailed = 0;
    if (emailOn && settings.alertEmail) {
      emailed = await this.alerts.emailAdmins({
        kind: 'weekly',
        subject: `[TrasterOS] Resumen semanal: MRR ${euro(overview.mrr.total)} sin IVA · ${overview.payingTenants} que pagan`,
        html,
        text,
      });
    }
    const chatted = chatOn ? await this.chat.send(text, 'weekly') : null;
    if (emailed > 0 || chatted?.sent) {
      await saveSnapshot(this.admin, 'weekly', today, { ...snapshot });
      this.logger.log(`[weekly-digest] resumen enviado (correos=${emailed})`);
      return { sent: true, reason: null };
    }
    const noChannel = !emailOn && chatted?.reason === 'no_channel';
    return { sent: false, reason: noChannel ? 'no_channel' : 'delivery_failed' };
  }

  /** Lo ocurrido en los últimos 7 días frente a los 7 anteriores. */
  private async weekFlows(now: Date): Promise<Kpi[]> {
    const from = new Date(now.getTime() - 7 * DAY_MS);
    const before = new Date(now.getTime() - 14 * DAY_MS);
    const signups = (gte: Date, lt: Date) =>
      this.admin.tenant.count({ where: { billingExempt: false, createdAt: { gte, lt } } });
    const [newNow, newBefore, payers, cashNow, cashBefore] = await Promise.all([
      signups(from, now),
      signups(before, from),
      loadPayerLifecycles(this.admin, now),
      platformCashBetween(this.admin, from, now),
      platformCashBetween(this.admin, before, from),
    ]);
    const lost = (a: Date, b: Date) => payers.filter((p) => churnedBetween(p, a, b)).length;
    return [
      {
        label: 'Cobrado (con IVA)',
        value: euro(cashNow.net),
        change: delta(cashNow.net, cashBefore.net, euro),
        path: '/admin/finance',
      },
      {
        label: 'Altas',
        value: String(newNow),
        change: delta(newNow, newBefore),
        path: '/admin/tenants',
      },
      {
        label: 'Bajas de clientes que pagaban',
        value: String(lost(from, now)),
        change: delta(lost(from, now), lost(before, from)),
        path: '/admin/metrics',
      },
    ];
  }

  /** Renderiza el email HTML + texto plano en español. */
  private render(
    overview: Awaited<ReturnType<AdminMetricsService['getOverview']>>,
    lastMovement: {
      newMrr: number;
      churn: number;
      net: number;
      nrr: number | null;
    } | null,
    monthName: string,
    atRisk: Awaited<ReturnType<AdminTenantsService['getAtRisk']>>,
    /** `null` si no se han podido calcular. */
    businessAlerts: AdminBusinessAlertDto[] | null,
    previous: WeeklySnapshot | null,
    week: Kpi[],
    goals: AdminBusinessGoalsDto | null,
  ): { html: string; text: string } {
    const alerts = businessAlerts ?? [];
    const alertsFailed =
      businessAlerts === null ? 'No se han podido calcular los avisos de negocio.' : null;
    const metricsUrl = this.chat.panelUrl('/admin/metrics');
    const netNew = lastMovement ? lastMovement.net : 0;
    const churn = lastMovement ? lastMovement.churn : 0;
    const nrr = lastMovement && lastMovement.nrr !== null ? `${lastMovement.nrr} %` : '—';

    // Cómo está todo, con lo que ha cambiado desde el resumen anterior.
    const kpi = (label: string, value: string, path: string, change?: string | null): Kpi => ({
      label,
      value,
      path,
      change: change ?? null,
    });
    const kpis: Kpi[] = [
      kpi(
        'MRR (sin IVA)',
        euro(overview.mrr.total),
        '/admin/metrics',
        delta(overview.mrr.total, previous?.mrr, euro),
      ),
      kpi(
        `Net New MRR (${monthName})`,
        `${netNew >= 0 ? '+' : ''}${euro(netNew)}`,
        '/admin/metrics',
      ),
      kpi(`MRR perdido por bajas (${monthName})`, euro(churn), '/admin/metrics'),
      kpi(`NRR (${monthName})`, nrr, '/admin/metrics'),
      kpi('ARPU (sin IVA)', euro(overview.averageRevenuePerTenant), '/admin/metrics'),
      kpi(
        'Tenants que pagan',
        String(overview.payingTenants),
        '/admin/tenants',
        delta(overview.payingTenants, previous?.paying),
      ),
      kpi(
        'Con el pago atrasado',
        String(overview.tenants.pastDue),
        '/admin/receivables',
        delta(overview.tenants.pastDue, previous?.pastDue),
      ),
      kpi(
        'Pruebas terminadas sin pagar (solo lectura)',
        String(overview.tenants.readOnly),
        '/admin/trials',
        delta(overview.tenants.readOnly, previous?.readOnly),
      ),
      kpi('Nuevos tenants (este mes)', String(overview.signupsThisMonth), '/admin/tenants'),
      kpi('Bajas (este mes)', String(overview.cancellationsThisMonth), '/admin/metrics'),
      kpi(
        'Trials en curso',
        String(overview.tenants.trial),
        '/admin/trials',
        delta(overview.tenants.trial, previous?.trials),
      ),
      kpi('Trials por convertir (≤7 d)', String(overview.trialsExpiringSoon), '/admin/trials'),
      kpi(
        'Tickets de soporte abiertos',
        String(overview.openSupportTickets),
        '/admin/support',
        delta(overview.openSupportTickets, previous?.tickets),
      ),
    ];
    const { progress } = goals ?? { progress: null };
    const goalRows: Kpi[] = progress
      ? (
          [
            ['MRR', progress.mrr, euro],
            ['Altas del mes', progress.signups, String],
            ['Conversión de pruebas (%)', progress.trialConversion, String],
            ['Cobrado del mes', progress.collected, euro],
          ] as const
        ).flatMap(([label, g, format]) =>
          g
            ? [
                kpi(
                  label,
                  `${format(g.current)} de ${format(g.target)} (${Math.round(g.pct)} %)`,
                  '/admin/metrics',
                ),
              ]
            : [],
        )
      : [];
    const sections: { title: string; rows: Kpi[] }[] = [
      { title: 'Últimos 7 días (frente a los 7 anteriores)', rows: week },
      { title: 'Cómo está ahora', rows: kpis },
      ...(goalRows.length > 0 ? [{ title: 'Objetivos', rows: goalRows }] : []),
    ];
    const changeText = (k: Kpi) => (k.change ? ` (${k.change})` : '');

    // Top tenants en riesgo (past_due + trials por expirar), primeros 5.
    const risk = [...atRisk.pastDue, ...atRisk.trialExpiring].slice(0, 5);

    // --- Texto plano ---
    const textLines: string[] = ['Resumen semanal de KPIs — TrasterOS', ''];
    if (alerts.length > 0) {
      textLines.push('Avisos:');
      for (const a of alerts) textLines.push(`⚠ ${a.title}. ${a.detail}`);
      textLines.push('');
    }
    if (alertsFailed) textLines.push(alertsFailed, '');
    for (const section of sections) {
      textLines.push(`${section.title}:`);
      for (const k of section.rows) textLines.push(`- ${k.label}: ${k.value}${changeText(k)}`);
      textLines.push('');
    }
    if (risk.length > 0) {
      textLines.push('', 'Tenants a vigilar:');
      for (const t of risk) {
        textLines.push(
          `- ${t.name.replace(/\s+/g, ' ')} (${t.slug}) — ${t.detail} ${this.chat.panelUrl(`/admin/tenants/${t.id}`)}`,
        );
      }
    }
    textLines.push(
      '',
      `Ver las métricas: ${metricsUrl}`,
      `Cobros pendientes: ${this.chat.panelUrl('/admin/receivables')}`,
      `Pruebas: ${this.chat.panelUrl('/admin/trials')}`,
      `Soporte: ${this.chat.panelUrl('/admin/support')}`,
    );

    // --- HTML ---
    const row = (k: Kpi) =>
      `<tr><td style="padding:6px 12px 6px 0"><a href="${escapeHtml(this.chat.panelUrl(k.path))}" style="color:#555">${escapeHtml(k.label)}</a></td><td style="padding:6px 0;font-weight:600;text-align:right">${escapeHtml(k.value)}${
        k.change
          ? ` <span style="font-weight:400;color:#777">${escapeHtml(changeText(k).trim())}</span>`
          : ''
      }</td></tr>`;
    const tables = sections
      .map(
        (section) =>
          `<h3 style="margin:20px 0 4px;font-size:14px">${escapeHtml(section.title)}</h3><table style="border-collapse:collapse;width:100%;max-width:480px">${section.rows.map(row).join('')}</table>`,
      )
      .join('\n');
    let riskHtml = '';
    if (risk.length > 0) {
      const items = risk
        .map(
          (t) =>
            `<li><a href="${escapeHtml(this.chat.panelUrl(`/admin/tenants/${t.id}`))}">${escapeHtml(t.name)}</a> (${escapeHtml(t.slug)}) — ${escapeHtml(t.detail)}</li>`,
        )
        .join('');
      riskHtml = `<h3 style="margin:20px 0 8px">Tenants a vigilar</h3><ul>${items}</ul>`;
    }
    const alertsHtml =
      alerts.length > 0
        ? `<div style="margin:0 0 16px;padding:10px 12px;border:1px solid #f3c27a;background:#fff8ec;border-radius:8px"><strong>Avisos</strong><ul style="margin:6px 0 0;padding-left:18px">${alerts
            .map((a) => `<li><strong>${escapeHtml(a.title)}</strong>. ${escapeHtml(a.detail)}</li>`)
            .join('')}</ul></div>`
        : alertsFailed
          ? `<p style="margin:0 0 16px">${alertsFailed}</p>`
          : '';
    const html =
      platformEmailShell(`<p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#0F172A">Resumen semanal de KPIs</p>
${alertsHtml}
${tables}
${riskHtml}
<p style="margin:20px 0 0"><a href="${escapeHtml(metricsUrl)}">Ver las métricas en el panel</a></p>`);

    return { html, text: textLines.join('\n') };
  }
}
