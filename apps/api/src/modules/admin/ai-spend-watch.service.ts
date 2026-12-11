import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { daysInMonth, loadAiSpend } from '../../common/ai-spend';
import { currentMonth, todayInTimezone } from '../../common/format';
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
export type AiSpendLevel = 'capped' | 'reached' | 'near' | 'projected';

/** Qué escalones del aviso se han alcanzado, de más a menos grave. */
export function aiSpendLevels(args: {
  costUsd: number;
  projectedUsd: number;
  alertUsd: number;
  dayOfMonth: number;
  /** Tope duro (opcional): al alcanzarlo la IA queda pausada. */
  capUsd?: number | null;
}): AiSpendLevel[] {
  const { costUsd, projectedUsd, alertUsd, dayOfMonth, capUsd } = args;
  const levels: AiSpendLevel[] = [];
  // Un tope a 0 es un bloqueo puesto a propósito: no se avisa de él.
  if (capUsd && costUsd >= capUsd) levels.push('capped');
  if (!(alertUsd > 0)) return levels;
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
 * IA»: al llegar al 80 %, al superarlo y cuando la previsión del mes lo supera;
 * y cuando se alcanza el tope duro (la IA queda pausada).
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

  /**
   * Gasto estimado desde `since`, con la misma definición que «Asistente IA» y
   * Finanzas (`loadAiSpend`): la IA de los tenants con nuestra clave y el uso
   * propio de la plataforma. WhatsApp va aparte.
   */
  async costSince(since: Date): Promise<number> {
    const spend = await loadAiSpend(
      this.admin,
      {
        inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
        outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
      },
      since,
    );
    return spend.totalUsd;
  }

  /** Comprueba el gasto del mes y avisa del escalón nuevo, si lo hay. */
  async check(now = new Date()): Promise<{ level: AiSpendLevel | null }> {
    const settings = await this.admin.platformAiSettings.findFirst({
      select: { monthlyCostAlertUsd: true, monthlyCostCapUsd: true },
    });
    const alertUsd = Number(settings?.monthlyCostAlertUsd ?? 0);
    const capUsd = Number(settings?.monthlyCostCapUsd ?? 0);
    // Sin umbral ni tope (o a 0) no hay aviso.
    if (!(alertUsd > 0) && !(capUsd > 0)) return { level: null };
    const month = currentMonth(now);
    const today = todayInTimezone('Europe/Madrid', now);
    const costUsd = await this.costSince(month.start);
    const elapsedDays = Math.max((now.getTime() - month.start.getTime()) / 86_400_000, 1);
    const projectedUsd = (costUsd / elapsedDays) * daysInMonth(month.key);

    const fresh: AiSpendLevel[] = [];
    for (const level of aiSpendLevels({
      costUsd,
      projectedUsd,
      alertUsd,
      dayOfMonth: today.getUTCDate(),
      capUsd,
    })) {
      const id = `${month.key}:${level === 'capped' ? capUsd : alertUsd}:${level}`;
      if (await claimAlert(this.admin, 'ai_spend', id, ONCE_A_MONTH_MINUTES)) fresh.push(level);
    }
    // Si ya se avisó de algo más grave este mes, lo menor no aporta.
    const [level] = fresh;
    if (!level) return { level: null };
    if (
      level !== 'capped' &&
      level !== 'reached' &&
      (await this.alreadySent(month.key, alertUsd, 'reached'))
    ) {
      return { level: null };
    }
    await this.notify(level, costUsd, projectedUsd, level === 'capped' ? capUsd : alertUsd);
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
      capped: `IA pausada: el gasto del mes ha llegado a tu tope de ${usd(alertUsd)}`,
      reached: `El gasto de IA del mes ha superado tu aviso de ${usd(alertUsd)}`,
      near: `El gasto de IA del mes va por el 80 % de tu aviso de ${usd(alertUsd)}`,
      projected: `El gasto de IA va camino de superar tu aviso de ${usd(alertUsd)}`,
    }[level];
    const body =
      level === 'capped'
        ? `Llevas ${usd(costUsd)} este mes. Los tenants sin clave propia se quedan sin asistente ni chat web hasta el mes que viene o hasta que subas el tope.`
        : `Llevas ${usd(costUsd)} este mes; a este ritmo acabará en ${usd(Math.max(projectedUsd, costUsd))}.`;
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
