import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { aiCostOfRows } from '../../common/ai-pricing';
import { currentMonth, todayInTimezone } from '../../common/format';
import { OWN_KEY_AI_FEATURES } from '../../common/saas-metrics';
import { escapeHtml } from '../../common/tenant-email-layout';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { claimAlert } from './alert-state';
import { ChatAlertsService } from './chat-alerts.service';
import { PlatformAlertsService } from './platform-alerts.service';

import type { Env } from '../../config/env.schema';

/** Cada escalón se avisa una vez al mes (más de lo que dura el mes). */
const ONCE_A_MONTH_MINUTES = 40 * 24 * 60;
/** Antes de este día la previsión extrapola demasiado poco. */
const PROJECTION_FROM_DAY = 5;

/** De más a menos grave: se manda el primero de los que son nuevos. */
export type AiSpendLevel = 'reached' | 'near' | 'projected';

/** Qué escalones del aviso se han alcanzado, de más a menos grave. */
export function aiSpendLevels(args: {
  costUsd: number;
  projectedUsd: number;
  alertUsd: number;
  dayOfMonth: number;
}): AiSpendLevel[] {
  const { costUsd, projectedUsd, alertUsd, dayOfMonth } = args;
  if (!(alertUsd > 0)) return [];
  const levels: AiSpendLevel[] = [];
  if (costUsd >= alertUsd) levels.push('reached');
  if (costUsd >= alertUsd * 0.8) levels.push('near');
  if (dayOfMonth >= PROJECTION_FROM_DAY && projectedUsd >= alertUsd) levels.push('projected');
  return levels;
}

/** 12.5 → «12,50 $». */
function usd(n: number): string {
  return `${n.toFixed(2).replace('.', ',')} $`;
}

/**
 * Aviso del gasto de IA que paga la plataforma frente al umbral de «Asistente
 * IA»: al llegar al 80 %, al superarlo y cuando la previsión del mes lo supera.
 * Cada escalón una vez al mes, por notificación del panel (y móvil), Telegram o
 * Slack y los emails de Alertas; no depende del aviso diario.
 */
@Injectable()
export class AiSpendWatchService {
  private readonly logger = new Logger(AiSpendWatchService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly chat: ChatAlertsService,
    private readonly platformAlerts: PlatformAlertsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Gasto estimado desde `since`: el de los tenants con nuestra clave y el propio del panel. */
  async costSince(since: Date): Promise<number> {
    const [tenants, own] = await Promise.all([
      this.admin.aiUsageEvent.groupBy({
        by: ['model'],
        where: {
          countsAsQuery: false,
          ownKey: false,
          feature: { notIn: OWN_KEY_AI_FEATURES },
          createdAt: { gte: since },
        },
        _sum: { inputTokens: true, outputTokens: true },
      }),
      this.admin.platformAiUsageEvent.groupBy({
        by: ['model'],
        where: { createdAt: { gte: since } },
        _sum: { inputTokens: true, outputTokens: true },
      }),
    ]);
    return aiCostOfRows(
      [...tenants, ...own].map((t) => ({
        model: t.model,
        inputTokens: t._sum.inputTokens ?? 0,
        outputTokens: t._sum.outputTokens ?? 0,
      })),
      {
        inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
        outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
      },
    );
  }

  /** Comprueba el gasto del mes y avisa del escalón nuevo, si lo hay. */
  async check(now = new Date()): Promise<{ level: AiSpendLevel | null }> {
    const settings = await this.admin.platformAiSettings.findFirst({
      select: { monthlyCostAlertUsd: true },
    });
    const alertUsd = Number(settings?.monthlyCostAlertUsd ?? 0);
    // Sin umbral (o a 0) no hay aviso.
    if (!(alertUsd > 0)) return { level: null };
    const month = currentMonth(now);
    const today = todayInTimezone('Europe/Madrid', now);
    const monthDays = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0),
    ).getUTCDate();
    const costUsd = await this.costSince(month.start);
    const elapsedDays = Math.max((now.getTime() - month.start.getTime()) / 86_400_000, 1);
    const projectedUsd = (costUsd / elapsedDays) * monthDays;

    const fresh: AiSpendLevel[] = [];
    for (const level of aiSpendLevels({
      costUsd,
      projectedUsd,
      alertUsd,
      dayOfMonth: today.getUTCDate(),
    })) {
      const id = `${month.key}:${alertUsd}:${level}`;
      if (await claimAlert(this.admin, 'ai_spend', id, ONCE_A_MONTH_MINUTES)) fresh.push(level);
    }
    // Si ya se avisó de algo más grave este mes, lo menor no aporta.
    const [level] = fresh;
    if (!level) return { level: null };
    if (level !== 'reached' && (await this.alreadySent(month.key, alertUsd, 'reached'))) {
      return { level: null };
    }
    await this.notify(level, costUsd, projectedUsd, alertUsd);
    return { level };
  }

  private async alreadySent(month: string, alertUsd: number, level: AiSpendLevel) {
    return (
      (await this.admin.securityAlertState.count({
        where: { kind: 'ai_spend', identifier: `${month}:${alertUsd}:${level}` },
      })) > 0
    );
  }

  private async notify(
    level: AiSpendLevel,
    costUsd: number,
    projectedUsd: number,
    alertUsd: number,
  ): Promise<void> {
    const title = {
      reached: `El gasto de IA del mes ha superado tu aviso de ${usd(alertUsd)}`,
      near: `El gasto de IA del mes va por el 80 % de tu aviso de ${usd(alertUsd)}`,
      projected: `El gasto de IA va camino de superar tu aviso de ${usd(alertUsd)}`,
    }[level];
    const body = `Llevas ${usd(costUsd)} este mes; a este ritmo acabará en ${usd(Math.max(projectedUsd, costUsd))}.`;
    const url = this.chat.panelUrl('/admin/ai');
    await this.admin.superAdminNotification.create({
      data: { type: 'ai.spend_alert', title, body, link: '/admin/ai' },
    });
    await this.chat.send(`💸 ${title}\n${body}\n${url}`, 'ai_spend').catch((err: unknown) => {
      this.logger.warn(`Aviso de gasto de IA por chat: ${(err as Error).message}`);
    });
    await this.platformAlerts
      .emailAdmins({
        kind: 'ai_spend',
        subject: `[TrasterOS] ${title}`,
        html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(url)}">Ver el uso de la IA</a></p>`,
        text: `${body}\n\n${url}`,
      })
      .catch((err: unknown) => {
        this.logger.warn(`Aviso de gasto de IA por correo: ${(err as Error).message}`);
      });
  }
}
