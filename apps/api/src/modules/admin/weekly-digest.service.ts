import { Injectable, Logger } from '@nestjs/common';
import { platformEmailShell } from '@storageos/shared';

import { formatEurGrouped as euro, todayInTimezone } from '../../common/format';
import { madridMonthIndex, monthIndexLongLabel } from '../../common/saas-metrics';

import { AdminBusinessService } from './admin-business.service';
import { AdminMetricsService } from './admin-metrics.service';
import { AdminTenantsService } from './admin-tenants.service';
import { ChatAlertsService } from './chat-alerts.service';
import { MrrSnapshotService } from './mrr-snapshot.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type { AdminBusinessAlertDto, AdminWeeklyDigestResultDto } from '@storageos/shared';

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
  ) {}

  /**
   * Envía el resumen semanal si está activo y hay un email destino. Lo disparan
   * el cron semanal (lunes 08:00) y el botón «Enviar ahora».
   */
  async sendWeeklyDigest(): Promise<AdminWeeklyDigestResultDto> {
    const settings = await this.alerts.getSettings();
    const emailOn = settings.weeklyDigestEnabled && Boolean(settings.alertEmail);
    // También por Telegram/Slack si está activado en «Avisos por chat».
    const chatOn = await this.chat.weeklyEnabled();
    if (!emailOn && !chatOn) {
      return { sent: false, reason: 'disabled_or_no_email' };
    }

    const [overview, movements, atRisk, business] = await Promise.all([
      this.metrics.getOverview(),
      this.mrr.getMovements(2),
      this.tenants.getAtRisk(),
      this.business.businessAlerts().catch((err: unknown) => {
        this.logger.warn(`[weekly-digest] avisos de negocio: ${(err as Error).message}`);
        return null;
      }),
    ]);

    // La primera semana, el mes que acaba de cerrar (el nuevo aún está a cero);
    // después, el mes en curso. Cada cifra dice de qué mes es.
    const now = new Date();
    const closed = todayInTimezone('Europe/Madrid', now).getUTCDate() <= 7;
    const movement = movements.months.at(closed ? -2 : -1) ?? null;
    const monthName = monthIndexLongLabel(madridMonthIndex(now) - (closed ? 1 : 0));
    const { html, text } = this.render(
      overview,
      movement,
      closed ? monthName : `${monthName}, en curso`,
      atRisk,
      business?.alerts ?? null,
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
      this.logger.log(`[weekly-digest] resumen enviado (correos=${emailed})`);
      return { sent: true, reason: null };
    }
    const noChannel = !emailOn && chatted?.reason === 'no_channel';
    return { sent: false, reason: noChannel ? 'no_channel' : 'delivery_failed' };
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
  ): { html: string; text: string } {
    const alerts = businessAlerts ?? [];
    const alertsFailed =
      businessAlerts === null ? 'No se han podido calcular los avisos de negocio.' : null;
    const metricsUrl = this.chat.panelUrl('/admin/metrics');
    const netNew = lastMovement ? lastMovement.net : 0;
    const churn = lastMovement ? lastMovement.churn : 0;
    const nrr = lastMovement && lastMovement.nrr !== null ? `${lastMovement.nrr} %` : '—';

    // KPIs principales (label, valor).
    const kpis: [string, string][] = [
      ['MRR (sin IVA)', euro(overview.mrr.total)],
      [`Net New MRR (${monthName})`, `${netNew >= 0 ? '+' : ''}${euro(netNew)}`],
      [`MRR perdido por bajas (${monthName})`, euro(churn)],
      [`NRR (${monthName})`, nrr],
      ['ARPU (sin IVA)', euro(overview.averageRevenuePerTenant)],
      ['Tenants que pagan', String(overview.payingTenants)],
      ['Con el pago atrasado', String(overview.tenants.pastDue)],
      ['Pruebas terminadas sin pagar (solo lectura)', String(overview.tenants.readOnly)],
      ['Nuevos tenants (este mes)', String(overview.signupsThisMonth)],
      ['Bajas (este mes)', String(overview.cancellationsThisMonth)],
      ['Trials en curso', String(overview.tenants.trial)],
      ['Trials por convertir (≤7 d)', String(overview.trialsExpiringSoon)],
      ['Tickets de soporte abiertos', String(overview.openSupportTickets)],
    ];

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
    for (const [label, value] of kpis) textLines.push(`- ${label}: ${value}`);
    if (risk.length > 0) {
      textLines.push('', 'Tenants a vigilar:');
      for (const t of risk) {
        textLines.push(
          `- ${t.name.replace(/\s+/g, ' ')} (${t.slug}) — ${t.detail} ${this.chat.panelUrl(`/admin/tenants/${t.id}`)}`,
        );
      }
    }
    textLines.push('', `Ver las métricas: ${metricsUrl}`);

    // --- HTML ---
    const rows = kpis
      .map(
        ([label, value]) =>
          `<tr><td style="padding:6px 12px;color:#555">${escapeHtml(label)}</td><td style="padding:6px 12px;font-weight:600;text-align:right">${escapeHtml(value)}</td></tr>`,
      )
      .join('');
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
<table style="border-collapse:collapse;min-width:320px">${rows}</table>
${riskHtml}
<p style="margin:20px 0 0"><a href="${escapeHtml(metricsUrl)}">Ver las métricas en el panel</a></p>`);

    return { html, text: textLines.join('\n') };
  }
}
