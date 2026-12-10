/**
 * Gasto de IA de la plataforma en un periodo. Es la definición única: la usan
 * Asistente IA y Finanzas (y la puede usar el aviso de gasto).
 *
 * - `assistant`: la IA del panel, del área de clientes y del chat de la web de
 *   los tenants con la clave de la plataforma.
 * - `platformOwn`: lo que usa la propia plataforma (asistente de SEO del panel
 *   admin, resumen de cuentas de los comerciales y las pruebas).
 * - `whatsapp`: la IA de WhatsApp con la clave de la plataforma. Va aparte.
 *
 * Lo hecho con la clave propia de un tenant no nos cuesta y no entra.
 */
import { aiCostUsd, type AiModelPrice } from './ai-pricing';
import { OWN_KEY_AI_FEATURES } from './saas-metrics';

import type { PrismaAdminService } from '../modules/database/prisma-admin.service';

/** `feature` de las respuestas de WhatsApp con la clave de la plataforma. */
export const WHATSAPP_AI_FEATURE = 'whatsapp';

export interface AiSpend {
  assistant: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    byTenant: Map<string, { calls: number; costUsd: number }>;
  };
  platformOwn: { calls: number; costUsd: number };
  whatsapp: { calls: number; costUsd: number };
  /** IA del asistente: `assistant` + `platformOwn` (sin WhatsApp). */
  totalUsd: number;
}

const SUMS = {
  inputTokens: true,
  outputTokens: true,
  cacheWriteTokens: true,
  cacheReadTokens: true,
} as const;

export async function loadAiSpend(
  admin: PrismaAdminService,
  fallback: AiModelPrice,
  from: Date,
  to?: Date,
): Promise<AiSpend> {
  const createdAt = { gte: from, ...(to ? { lt: to } : {}) };
  const [calls, platform] = await Promise.all([
    admin.aiUsageEvent.groupBy({
      by: ['tenantId', 'feature', 'model'],
      // Solo las llamadas al modelo (no las reservas de consulta del límite).
      where: {
        countsAsQuery: false,
        ownKey: false,
        feature: { notIn: OWN_KEY_AI_FEATURES },
        createdAt,
      },
      _sum: SUMS,
      _count: { _all: true },
    }),
    admin.platformAiUsageEvent.groupBy({
      by: ['model'],
      where: { createdAt },
      _sum: SUMS,
      _count: { _all: true },
    }),
  ]);
  const costOf = (r: (typeof calls)[number] | (typeof platform)[number]) =>
    aiCostUsd(r.model, r._sum.inputTokens ?? 0, r._sum.outputTokens ?? 0, fallback, {
      cacheWriteTokens: r._sum.cacheWriteTokens ?? 0,
      cacheReadTokens: r._sum.cacheReadTokens ?? 0,
    });
  const spend: AiSpend = {
    assistant: { inputTokens: 0, outputTokens: 0, costUsd: 0, byTenant: new Map() },
    platformOwn: { calls: 0, costUsd: 0 },
    whatsapp: { calls: 0, costUsd: 0 },
    totalUsd: 0,
  };
  for (const r of calls) {
    const cost = costOf(r);
    if (r.feature === WHATSAPP_AI_FEATURE) {
      spend.whatsapp.calls += r._count._all;
      spend.whatsapp.costUsd += cost;
      continue;
    }
    spend.assistant.inputTokens += r._sum.inputTokens ?? 0;
    spend.assistant.outputTokens += r._sum.outputTokens ?? 0;
    spend.assistant.costUsd += cost;
    const t = spend.assistant.byTenant.get(r.tenantId) ?? { calls: 0, costUsd: 0 };
    t.calls += r._count._all;
    t.costUsd += cost;
    spend.assistant.byTenant.set(r.tenantId, t);
  }
  for (const r of platform) {
    spend.platformOwn.calls += r._count._all;
    spend.platformOwn.costUsd += costOf(r);
  }
  spend.totalUsd = spend.assistant.costUsd + spend.platformOwn.costUsd;
  return spend;
}

/** Días que tiene el mes `AAAA-MM`. */
export function daysInMonth(key: string): number {
  const [y, m] = key.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
