import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEMO_TENANT_TAG,
  type WhatsappAiCostsDto,
  type WhatsappAiTenantRowDto,
} from '@storageos/shared';

import { aiCostUsd, aiPriceSource } from '../../common/ai-pricing';
import { packGrant, packWhere } from '../../common/ai-reply-packs';
import { daysInMonth, WHATSAPP_AI_FEATURE } from '../../common/ai-spend';
import { currentMonth } from '../../common/format';
import { listPriceWithoutVat, PAYING_TENANT_WHERE } from '../../common/saas-metrics';
import { tenantHasFeature } from '../../common/tenant-features';
import { RELEASABLE_TENANT } from '../../common/tenant-suspension';
import { loadUsdEurRate } from '../../common/usd-eur-rate';
import { platformPricing } from '../billing-saas/platform-pricing';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { WhatsappAiLimitsService } from './whatsapp-ai-limits.service';

import type { Env } from '../../config/env.schema';

const FEATURE = 'whatsapp_business';

const SUMS = {
  inputTokens: true,
  outputTokens: true,
  cacheWriteTokens: true,
  cacheReadTokens: true,
} as const;

interface UsageGroup {
  model: string;
  _sum: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheWriteTokens: number | null;
    cacheReadTokens: number | null;
  };
}

const cents = (n: number) => Math.round(n * 100) / 100;
/** El coste de la IA son céntimos: con cuatro decimales no se queda en cero. */
const fine = (n: number) => Math.round(n * 10_000) / 10_000;

/** Coste del mes, margen del extra y los negocios que usan la IA de WhatsApp. */
@Injectable()
export class WhatsappAiOverviewService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
    private readonly limits: WhatsappAiLimitsService,
  ) {}

  private costUsdOf(r: UsageGroup): number {
    const fallback = {
      inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
      outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
    };
    return aiCostUsd(r.model, r._sum.inputTokens ?? 0, r._sum.outputTokens ?? 0, fallback, {
      cacheWriteTokens: r._sum.cacheWriteTokens ?? 0,
      cacheReadTokens: r._sum.cacheReadTokens ?? 0,
    });
  }

  private async settings() {
    const [row, rate] = await Promise.all([
      this.admin.platformWhatsappAiSettings.findFirst(),
      loadUsdEurRate(this.admin),
    ]);
    return {
      enabled: row?.enabled ?? false,
      available: !!row?.enabled && !!row.apiKeyEncrypted && !!row.model,
      limit: row ? row.monthlyReplyLimit : 300,
      rate,
    };
  }

  /**
   * Lo que paga cada negocio al mes, sin IVA, por el extra de WhatsApp y por
   * sus paquetes de respuestas (estos, además, aparte: negocios, unidades e
   * importe).
   */
  private async payments(): Promise<{
    byTenant: Map<string, number>;
    packs: { paying: number; units: number; revenueEur: number };
  }> {
    const [pricing, rows] = await Promise.all([
      platformPricing(this.admin),
      this.admin.tenantSubscriptionAddon.findMany({
        where: {
          suspendedAt: null,
          addon: { OR: [{ feature: FEATURE }, packWhere('whatsapp')] },
          // La cuenta de demostración y las exentas no pagan.
          tenant: { ...PAYING_TENANT_WHERE, NOT: { tags: { has: DEMO_TENANT_TAG } } },
        },
        select: {
          tenantId: true,
          priceMonthly: true,
          quantity: true,
          addon: { select: { feature: true } },
        },
      }),
    ]);
    const byTenant = new Map<string, number>();
    const packTenants = new Set<string>();
    const packs = { paying: 0, units: 0, revenueEur: 0 };
    for (const r of rows) {
      const net = listPriceWithoutVat(Number(r.priceMonthly) * r.quantity, pricing);
      byTenant.set(r.tenantId, (byTenant.get(r.tenantId) ?? 0) + net);
      // Un extra que da la función no es un paquete (aunque sume respuestas).
      if (r.addon.feature !== FEATURE) {
        packTenants.add(r.tenantId);
        packs.units += r.quantity;
        packs.revenueEur += net;
      }
    }
    packs.paying = packTenants.size;
    return { byTenant, packs };
  }

  async costs(now = new Date()): Promise<WhatsappAiCostsDto> {
    const month = currentMonth(now);
    const [settings, groups, replies, paid, addon, pricing, pack] = await Promise.all([
      this.settings(),
      this.admin.aiUsageEvent.groupBy({
        by: ['model'],
        where: {
          feature: WHATSAPP_AI_FEATURE,
          countsAsQuery: false,
          createdAt: { gte: month.start },
        },
        _sum: SUMS,
        _count: { _all: true },
      }),
      this.admin.whatsappMessage.count({
        where: {
          sender: 'assistant',
          aiKeySource: 'platform',
          status: { not: 'failed' },
          createdAt: { gte: month.start },
        },
      }),
      this.payments(),
      this.admin.subscriptionAddon.findFirst({
        where: { feature: FEATURE, isActive: true },
        orderBy: { createdAt: 'asc' },
        select: { priceMonthly: true },
      }),
      platformPricing(this.admin),
      this.admin.subscriptionAddon.findFirst({
        where: { isActive: true, isSystem: false, ...packWhere('whatsapp') },
        orderBy: [{ priceMonthly: 'asc' }, { createdAt: 'asc' }],
        select: { priceMonthly: true, grantsWhatsappReplies: true },
      }),
    ]);
    const payments = paid.byTenant;
    const packReplies = pack ? packGrant(pack, 'whatsapp') : null;
    const models = groups
      .map((g) => ({
        model: g.model,
        calls: g._count._all,
        inputTokens: g._sum.inputTokens ?? 0,
        outputTokens: g._sum.outputTokens ?? 0,
        costUsd: this.costUsdOf(g),
        priceSource: aiPriceSource(g.model),
      }))
      .sort((a, b) => b.costUsd - a.costUsd);
    const costUsd = models.reduce((n, m) => n + m.costUsd, 0);
    const costEur = costUsd * settings.rate;
    const day = Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', day: 'numeric' }).format(now),
    );
    const forecastEur = (costEur / day) * daysInMonth(month.key);
    const costPerReply = replies > 0 ? costEur / replies : null;
    const revenueEur = [...payments.values()].reduce((n, v) => n + v, 0);
    return {
      month: month.key,
      usdEurRate: settings.rate,
      replies,
      calls: models.reduce((n, m) => n + m.calls, 0),
      inputTokens: models.reduce((n, m) => n + m.inputTokens, 0),
      outputTokens: models.reduce((n, m) => n + m.outputTokens, 0),
      costUsd: fine(costUsd),
      costEur: fine(costEur),
      forecastEur: fine(forecastEur),
      costPerReplyEur: costPerReply === null ? null : fine(costPerReply),
      models: models.map(({ costUsd: usd, ...m }) => ({
        ...m,
        costEur: fine(usd * settings.rate),
      })),
      addon: {
        priceEur: addon ? cents(listPriceWithoutVat(Number(addon.priceMonthly), pricing)) : null,
        paying: payments.size,
        revenueEur: cents(revenueEur),
        marginEur: cents(revenueEur - forecastEur),
        fullLimitCostEur:
          costPerReply !== null && settings.limit !== null
            ? cents(costPerReply * settings.limit)
            : null,
      },
      packs: {
        priceEur: pack ? cents(listPriceWithoutVat(Number(pack.priceMonthly), pricing)) : null,
        replies: packReplies,
        paying: paid.packs.paying,
        units: paid.packs.units,
        revenueEur: cents(paid.packs.revenueEur),
        fullUseCostEur:
          costPerReply !== null && packReplies !== null ? cents(costPerReply * packReplies) : null,
      },
    };
  }

  /** Negocios con número de WhatsApp (o con modo o límite propios). */
  async tenants(): Promise<WhatsappAiTenantRowDto[]> {
    const { start } = currentMonth();
    const [settings, tenants, replies, usage, paid] = await Promise.all([
      this.settings(),
      this.admin.tenant.findMany({
        where: {
          deletedAt: null,
          OR: [
            { whatsappSettings: { isNot: null } },
            { whatsappAiMode: 'own' },
            { whatsappAiMonthlyLimit: { not: null } },
          ],
        },
        select: {
          id: true,
          name: true,
          status: true,
          whatsappAiMode: true,
          whatsappAiMonthlyLimit: true,
          whatsappSettings: {
            select: {
              enabled: true,
              displayPhone: true,
              assistantEnabled: true,
              ownAiApiKeyEncrypted: true,
              aiLastError: true,
              aiLastErrorAt: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      this.admin.whatsappMessage.groupBy({
        by: ['tenantId', 'aiKeySource'],
        where: {
          sender: 'assistant',
          aiKeySource: { not: null },
          status: { not: 'failed' },
          createdAt: { gte: start },
        },
        _count: { _all: true },
      }),
      this.admin.aiUsageEvent.groupBy({
        by: ['tenantId', 'model'],
        where: { feature: WHATSAPP_AI_FEATURE, countsAsQuery: false, createdAt: { gte: start } },
        _sum: SUMS,
      }),
      this.payments(),
    ]);
    const count = new Map(replies.map((r) => [`${r.tenantId}:${r.aiKeySource}`, r._count._all]));
    const cost = new Map<string, number>();
    for (const u of usage) {
      cost.set(u.tenantId, (cost.get(u.tenantId) ?? 0) + this.costUsdOf(u) * settings.rate);
    }
    const payments = paid.byTenant;
    const [features, limits] = await Promise.all([
      Promise.all(tenants.map((t) => tenantHasFeature(this.admin, t.id, FEATURE))),
      this.limits.forTenants(tenants.map((t) => t.id)),
    ]);
    return tenants.map((t, i) => {
      const s = t.whatsappSettings;
      const hasFeature = features[i] ?? false;
      const mode = t.whatsappAiMode === 'own' ? ('own' as const) : ('platform' as const);
      // El mismo límite que aplica el asistente (propio, de su plan o general, más paquetes).
      const replyLimit = limits.get(t.id);
      const limit = replyLimit ? replyLimit.limit : settings.limit;
      const platformReplies = count.get(`${t.id}:platform`) ?? 0;
      const ownKey = !!s?.ownAiApiKeyEncrypted;
      const responding =
        !!s?.enabled &&
        s.assistantEnabled &&
        hasFeature &&
        RELEASABLE_TENANT.status.in.some((x) => x === t.status);
      const limited = mode === 'platform' && limit !== null && limit > 0;
      const atLimit = limited && platformReplies >= limit;
      const platformUsable = mode === 'platform' && settings.available && limit !== 0 && !atLimit;
      return {
        tenantId: t.id,
        name: t.name,
        displayPhone: s?.displayPhone ?? null,
        responding,
        assistantEnabled: s?.assistantEnabled ?? false,
        hasFeature,
        aiMode: mode,
        ownLimit: t.whatsappAiMonthlyLimit,
        limit,
        extra: replyLimit?.extra ?? 0,
        planLimited: replyLimit?.source === 'plan',
        platformReplies,
        ownReplies: count.get(`${t.id}:own`) ?? 0,
        ownKeyConfigured: ownKey,
        nearLimit: limited && !atLimit && platformReplies >= Math.ceil(limit * 0.8),
        atLimit,
        withoutAi: responding && !platformUsable && !ownKey,
        lastError: s?.aiLastError ?? null,
        lastErrorAt: s?.aiLastErrorAt?.toISOString() ?? null,
        costEur: fine(cost.get(t.id) ?? 0),
        paysEur: payments.has(t.id) ? cents(payments.get(t.id) ?? 0) : null,
      };
    });
  }
}
