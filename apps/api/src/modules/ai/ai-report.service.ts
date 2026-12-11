import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AI_COST_MIN_SAMPLE,
  aiFeatureLabel,
  effectiveAiMonthlyLimit,
  resolvePlanFeatures,
  WEB_CHAT_AI_FEATURE,
  type AiCostByFeatureDto,
  type AiCostReportDto,
  type AiCostRowDto,
  type AiExtraMarginDto,
  type AiPlanMarginDto,
} from '@storageos/shared';

import { aiCostUsd, isKnownAiModel, type AiModelPrice } from '../../common/ai-pricing';
import { packGrant, packWhere } from '../../common/ai-reply-packs';
import { WHATSAPP_AI_FEATURE } from '../../common/ai-spend';
import { currentMonth, todayInTimezone, zonedDayStart } from '../../common/format';
import { listPriceWithoutVat, OWN_KEY_AI_FEATURES } from '../../common/saas-metrics';
import { loadUsdEurRate } from '../../common/usd-eur-rate';
import { platformPricing } from '../billing-saas/platform-pricing';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { PlatformAiSettingsService } from './platform-ai-settings.service';

import type { Env } from '../../config/env.schema';

const TIME_ZONE = 'Europe/Madrid';

interface UsageRow {
  day: string;
  tenant_id: string | null;
  feature: string;
  model: string;
  is_query: boolean;
  n: number;
  i: bigint;
  o: bigint;
  w: bigint;
  r: bigint;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
/** El coste de una consulta son fracciones de céntimo. */
const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

/**
 * Coste de la IA de un mes con la clave de la plataforma (la misma definición
 * que el gasto de la página: sin WhatsApp ni claves propias), desglosado por
 * función, modelo y día, y el margen de los extras y de cada plan.
 */
@Injectable()
export class AiReportService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly settings: PlatformAiSettingsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async report(month?: string): Promise<AiCostReportDto> {
    const key = month || currentMonth().key;
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(key)) {
      throw new BadRequestException({ code: 'invalid_month', message: 'Mes no válido (AAAA-MM).' });
    }
    const [y, m] = key.split('-').map(Number) as [number, number];
    const nextKey = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
    const from = zonedDayStart(`${key}-01`, TIME_ZONE);
    const to = zonedDayStart(`${nextKey}-01`, TIME_ZONE);
    const fallback: AiModelPrice = {
      inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
      outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
    };
    const [tenantRows, platformRows, usdEurRate] = await Promise.all([
      this.admin.$queryRaw<UsageRow[]>`
        SELECT to_char(created_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS day,
               tenant_id::text AS tenant_id, feature, model, counts_as_query AS is_query,
               COUNT(*)::int AS n,
               COALESCE(SUM(input_tokens), 0)::bigint AS i,
               COALESCE(SUM(output_tokens), 0)::bigint AS o,
               COALESCE(SUM(cache_write_tokens), 0)::bigint AS w,
               COALESCE(SUM(cache_read_tokens), 0)::bigint AS r
        FROM ai_usage_events
        WHERE created_at >= ${from} AND created_at < ${to} AND own_key = false
        GROUP BY 1, 2, 3, 4, 5`,
      this.admin.$queryRaw<UsageRow[]>`
        SELECT to_char(created_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS day,
               NULL::text AS tenant_id, feature, model, false AS is_query,
               COUNT(*)::int AS n,
               COALESCE(SUM(input_tokens), 0)::bigint AS i,
               COALESCE(SUM(output_tokens), 0)::bigint AS o,
               COALESCE(SUM(cache_write_tokens), 0)::bigint AS w,
               COALESCE(SUM(cache_read_tokens), 0)::bigint AS r
        FROM platform_ai_usage_events
        WHERE created_at >= ${from} AND created_at < ${to}
        GROUP BY 1, 2, 3, 4, 5`,
      loadUsdEurRate(this.admin),
    ]);

    const rows = new Map<string, AiCostRowDto>();
    const features = new Map<string, AiCostByFeatureDto>();
    const models = new Map<string, { calls: number; costUsd: number }>();
    const days = new Map<string, { queries: number; costUsd: number }>();
    const tenantCost = new Map<string, number>();
    /** Coste de las llamadas de los tenants, por función (para la media por consulta). */
    const tenantFeatureCost = new Map<string, number>();
    let whatsappCostUsd = 0;
    let costUsd = 0;

    for (const u of [...tenantRows, ...platformRows]) {
      if (OWN_KEY_AI_FEATURES.includes(u.feature)) continue;
      // Una reserva de consulta no lleva tokens; las llamadas, sí.
      const cost = u.is_query
        ? 0
        : aiCostUsd(u.model, Number(u.i), Number(u.o), fallback, {
            cacheWriteTokens: Number(u.w),
            cacheReadTokens: Number(u.r),
          });
      if (u.feature === WHATSAPP_AI_FEATURE) {
        whatsappCostUsd += cost;
        continue;
      }
      const queries = u.is_query ? u.n : 0;
      const calls = u.is_query ? 0 : u.n;
      const input = u.is_query ? 0 : Number(u.i);
      const output = u.is_query ? 0 : Number(u.o);
      costUsd += cost;

      const rowKey = `${u.day}|${u.feature}|${u.model}`;
      const row = rows.get(rowKey) ?? {
        date: u.day,
        feature: u.feature,
        model: u.model,
        queries: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      row.queries += queries;
      row.calls += calls;
      row.inputTokens += input;
      row.outputTokens += output;
      row.costUsd += cost;
      rows.set(rowKey, row);

      const f = features.get(u.feature) ?? {
        feature: u.feature,
        label: aiFeatureLabel(u.feature),
        queries: 0,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        avgCostPerQueryUsd: null,
      };
      f.queries += queries;
      f.calls += calls;
      f.inputTokens += input;
      f.outputTokens += output;
      f.costUsd += cost;
      features.set(u.feature, f);

      if (calls > 0) {
        const model = models.get(u.model) ?? { calls: 0, costUsd: 0 };
        model.calls += calls;
        model.costUsd += cost;
        models.set(u.model, model);
      }

      const day = days.get(u.day) ?? { queries: 0, costUsd: 0 };
      day.queries += queries;
      day.costUsd += cost;
      days.set(u.day, day);

      if (u.tenant_id) {
        tenantCost.set(u.tenant_id, (tenantCost.get(u.tenant_id) ?? 0) + cost);
        tenantFeatureCost.set(u.feature, (tenantFeatureCost.get(u.feature) ?? 0) + cost);
      }
    }

    // Media por consulta: solo funciones que cuentan consultas (las sugerencias
    // automáticas no) y solo lo de los tenants.
    let queries = 0;
    let queryCost = 0;
    let webReplies = 0;
    let webCost = 0;
    for (const f of features.values()) {
      if (f.queries === 0) continue;
      const cost = tenantFeatureCost.get(f.feature) ?? 0;
      f.avgCostPerQueryUsd = round6(cost / f.queries);
      if (f.feature === WEB_CHAT_AI_FEATURE) {
        webReplies += f.queries;
        webCost += cost;
      } else {
        queries += f.queries;
        queryCost += cost;
      }
    }
    const avgQuery = queries > 0 ? queryCost / queries : null;
    const avgWeb = webReplies > 0 ? webCost / webReplies : null;

    const [extras, plans] = await Promise.all([
      this.extraMargins(avgQuery, avgWeb, usdEurRate),
      this.planMargins(tenantCost, avgQuery, avgWeb, usdEurRate),
    ]);

    return {
      month: key,
      usdEurRate,
      costUsd: round2(costUsd),
      costEur: round2(costUsd * usdEurRate),
      whatsappCostUsd: round2(whatsappCostUsd),
      queries,
      webReplies,
      avgCostPerQueryUsd: avgQuery === null ? null : round6(avgQuery),
      avgCostPerWebReplyUsd: avgWeb === null ? null : round6(avgWeb),
      lowSample: queries < AI_COST_MIN_SAMPLE,
      byFeature: [...features.values()]
        .map((f) => ({ ...f, costUsd: round6(f.costUsd) }))
        .sort((a, b) => b.costUsd - a.costUsd),
      byModel: [...models]
        .map(([model, v]) => ({
          model,
          calls: v.calls,
          costUsd: round6(v.costUsd),
          priceKnown: isKnownAiModel(model),
        }))
        .sort((a, b) => b.costUsd - a.costUsd),
      days: this.daysOf(key, days),
      rows: [...rows.values()]
        .map((r) => ({ ...r, costUsd: round6(r.costUsd) }))
        .sort((a, b) => a.date.localeCompare(b.date) || a.feature.localeCompare(b.feature)),
      extras,
      plans,
    };
  }

  /** Todos los días del mes hasta hoy, también los que no tienen consumo. */
  private daysOf(
    key: string,
    days: Map<string, { queries: number; costUsd: number }>,
  ): AiCostReportDto['days'] {
    const [y, m] = key.split('-').map(Number) as [number, number];
    const today = todayInTimezone(TIME_ZONE).toISOString().slice(0, 10);
    const out: AiCostReportDto['days'] = [];
    for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
      const date = `${key}-${String(d).padStart(2, '0')}`;
      if (date > today) break;
      const v = days.get(date);
      out.push({ date, queries: v?.queries ?? 0, costUsd: round6(v?.costUsd ?? 0) });
    }
    return out;
  }

  /**
   * Extras que añaden consultas («IA ampliada») o respuestas del chat de la web
   * («Chat de la web ampliado»): precio frente a gastarlas todas.
   */
  private async extraMargins(
    avgQueryUsd: number | null,
    avgWebUsd: number | null,
    usdEurRate: number,
  ): Promise<AiExtraMarginDto[]> {
    const [pricing, addons] = await Promise.all([
      platformPricing(this.admin),
      this.admin.subscriptionAddon.findMany({
        where: { isActive: true, OR: [packWhere('ai'), packWhere('web_chat')] },
        orderBy: { priceMonthly: 'asc' },
        select: {
          slug: true,
          name: true,
          priceMonthly: true,
          grantsAiQueries: true,
          grantsWebChatReplies: true,
          tenantAddons: {
            where: { suspendedAt: null, tenant: { deletedAt: null } },
            select: { quantity: true, priceMonthly: true },
          },
        },
      }),
    ]);
    return addons.map((a) => {
      const price = listPriceWithoutVat(Number(a.priceMonthly), pricing);
      const queries = packGrant(a, 'ai');
      const webReplies = packGrant(a, 'web_chat');
      // Sin el coste medio de lo que da (consultas o respuestas), no hay cifra.
      const unknown =
        (queries > 0 && avgQueryUsd === null) || (webReplies > 0 && avgWebUsd === null);
      const cost = unknown
        ? null
        : (queries * (avgQueryUsd ?? 0) + webReplies * (avgWebUsd ?? 0)) * usdEurRate;
      return {
        slug: a.slug,
        name: a.name,
        priceEur: round2(price),
        queries,
        webReplies,
        fullUseCostEur: cost === null ? null : round2(cost),
        marginEur: cost === null ? null : round2(price - cost),
        unitsContracted: a.tenantAddons.reduce((s, t) => s + t.quantity, 0),
        revenueEur: round2(
          a.tenantAddons.reduce(
            (s, t) => s + listPriceWithoutVat(Number(t.priceMonthly) * t.quantity, pricing),
            0,
          ),
        ),
      };
    });
  }

  /** Cada plan con el asistente: su cuota frente a lo que cuesta su IA. */
  private async planMargins(
    tenantCost: Map<string, number>,
    avgQueryUsd: number | null,
    avgWebUsd: number | null,
    usdEurRate: number,
  ): Promise<AiPlanMarginDto[]> {
    const [pricing, plans, tenants] = await Promise.all([
      platformPricing(this.admin),
      this.admin.subscriptionPlan.findMany({
        where: { isActive: true },
        orderBy: { priceMonthly: 'asc' },
        select: { id: true, slug: true, name: true, priceMonthly: true, tenantFeatures: true },
      }),
      this.admin.tenant.findMany({
        where: { deletedAt: null, status: { in: ['active', 'trial'] } },
        select: { id: true, subscription: { select: { planId: true } } },
      }),
    ]);
    const { monthlyLimit, webLimit } = {
      monthlyLimit: this.settings.limits.monthlyQueryLimit,
      webLimit: this.settings.web.monthlyLimit,
    };
    return plans
      .filter((p) => resolvePlanFeatures(p).includes('ai_assistant'))
      .map((p) => {
        const members = tenants.filter((t) => t.subscription?.planId === p.id);
        const price = listPriceWithoutVat(Number(p.priceMonthly), pricing);
        const total = members.reduce((s, t) => s + (tenantCost.get(t.id) ?? 0), 0);
        const avgCost = members.length > 0 ? (total / members.length) * usdEurRate : 0;
        const queryLimit = effectiveAiMonthlyLimit({
          tenantLimit: null,
          planLimits: this.settings.planLimits,
          planSlug: p.slug,
          general: monthlyLimit,
        });
        // El chat web suma si ya se sabe lo que cuesta cada respuesta.
        const webFull = avgWebUsd === null ? 0 : webLimit === null ? null : webLimit * avgWebUsd;
        const fullUse =
          queryLimit === null || avgQueryUsd === null || webFull === null
            ? null
            : (queryLimit * avgQueryUsd + webFull) * usdEurRate;
        return {
          slug: p.slug,
          name: p.name,
          priceEur: round2(price),
          queryLimit,
          webLimit,
          tenants: members.length,
          avgCostEur: round2(avgCost),
          marginEur: round2(price - avgCost),
          fullUseCostEur: fullUse === null ? null : round2(fullUse),
          fullUseMarginEur: fullUse === null ? null : round2(price - fullUse),
        };
      });
  }
}
