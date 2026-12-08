import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { summarizePlatformCash } from '@storageos/shared';

import { aiCostOfRows } from '../../common/ai-pricing';
import { currentMonth } from '../../common/format';
import { platformInvoiceNetAggregate } from '../../common/platform-invoice-net';
import {
  chargedWithoutVat,
  currentMrrByTenant,
  listPriceWithoutVat,
  loadPlatformCash,
  madridMonthIndex,
  monthIndexLabel,
  monthIndexStart,
  OWN_KEY_AI_FEATURES,
  sameInstantLastYear,
} from '../../common/saas-metrics';
import { platformPricing } from '../billing-saas/platform-pricing';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Env } from '../../config/env.schema';
import type {
  AdminFinanceAiDto,
  AdminFinanceMonthDto,
  AdminFinanceOverviewDto,
  AdminFinanceReconciliationDto,
  AdminFinanceSource,
} from '@storageos/shared';

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Cobros sin factura y facturas sin cobro que se listan uno a uno. */
const RECONCILIATION_LIST_LIMIT = 200;

/**
 * Dashboard financiero del SaaS (cross-tenant): lo cobrado por forma de cobro
 * (Stripe, remesas SEPA, Redsys y lo apuntado a mano) con la definición única de
 * la plataforma (`loadPlatformCash`: cada cobro por su fecha, cada devolución
 * por la suya, sin cuentas exentas), serie mensual, lo devuelto en cada mes y
 * los cobros sin factura y facturas sin cobro. Lo cobrado, devuelto y facturado
 * va CON IVA; el MRR de los extras y la IA, SIN IVA. Meses en hora de España.
 */
@Injectable()
export class AdminFinanceService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** Lo que pagan por la IA (solo los tenants que pagan, sin IVA) y lo que cuesta este mes. */
  private async aiOverview(payingIds: string[]): Promise<AdminFinanceAiDto> {
    const month = currentMonth();
    const [addons, tokens, queries, own, pricing] = await Promise.all([
      this.admin.tenantSubscriptionAddon.findMany({
        where: {
          suspendedAt: null,
          tenantId: { in: payingIds },
          OR: [{ addon: { feature: 'ai_assistant' } }, { addon: { grantsAiQueries: { gt: 0 } } }],
        },
        select: { priceMonthly: true, quantity: true },
      }),
      this.admin.aiUsageEvent.groupBy({
        by: ['model'],
        where: {
          countsAsQuery: false,
          ownKey: false,
          feature: { notIn: OWN_KEY_AI_FEATURES },
          createdAt: { gte: month.start },
        },
        _sum: { inputTokens: true, outputTokens: true },
      }),
      this.admin.aiUsageEvent.count({
        where: { countsAsQuery: true, ownKey: false, createdAt: { gte: month.start } },
      }),
      this.admin.aiUsageEvent.count({
        where: { countsAsQuery: true, ownKey: true, createdAt: { gte: month.start } },
      }),
      platformPricing(this.admin),
    ]);
    // Coste con el precio de cada modelo (`ai-pricing.ts`); los que no
    // conocemos, con el de las variables de entorno.
    const cost = aiCostOfRows(
      tokens.map((t) => ({
        model: t.model,
        inputTokens: t._sum.inputTokens ?? 0,
        outputTokens: t._sum.outputTokens ?? 0,
      })),
      {
        inputPerMTokUsd: this.config.get('AI_COST_INPUT_PER_MTOK_USD', { infer: true }),
        outputPerMTokUsd: this.config.get('AI_COST_OUTPUT_PER_MTOK_USD', { infer: true }),
      },
    );
    const gross = addons.reduce((n, a) => n + Number(a.priceMonthly) * a.quantity, 0);
    return {
      revenueMonthly: round2(listPriceWithoutVat(gross, pricing)),
      costUsdThisMonth: round2(cost),
      queriesThisMonth: queries,
      ownKeyQueriesThisMonth: own,
    };
  }

  /**
   * Cobros pagados del periodo sin factura de suscripción y facturas del
   * periodo (sin las rectificativas ni las sustituidas) sin cobro asociado.
   */
  async reconciliation(from: Date): Promise<AdminFinanceReconciliationDto> {
    const [payments, invoices] = await Promise.all([
      this.admin.tenantSubscriptionPayment.findMany({
        where: {
          status: { in: ['paid', 'partially_refunded'] },
          paidAt: { gte: from },
          invoice: null,
          tenant: { billingExempt: false },
        },
        select: {
          id: true,
          tenantId: true,
          amount: true,
          provider: true,
          paidAt: true,
          tenant: { select: { name: true } },
        },
        orderBy: { paidAt: 'desc' },
      }),
      this.admin.platformInvoice.findMany({
        where: {
          issuedAt: { gte: from },
          paymentId: null,
          invoiceType: 'F1',
          status: { notIn: ['rectified', 'cancelled'] },
        },
        select: {
          id: true,
          fullNumber: true,
          tenantId: true,
          tenantName: true,
          total: true,
          issuedAt: true,
        },
        orderBy: { issuedAt: 'desc' },
      }),
    ]);
    return {
      paymentsWithoutInvoice: {
        count: payments.length,
        total: round2(payments.reduce((s, p) => s + Number(p.amount), 0)),
      },
      invoicesWithoutPayment: {
        count: invoices.length,
        total: round2(invoices.reduce((s, i) => s + Number(i.total), 0)),
      },
      payments: payments.slice(0, RECONCILIATION_LIST_LIMIT).map((p) => ({
        id: p.id,
        tenantId: p.tenantId,
        tenantName: p.tenant.name,
        amount: round2(Number(p.amount)),
        provider: p.provider,
        paidAt: (p.paidAt ?? new Date()).toISOString(),
      })),
      invoices: invoices.slice(0, RECONCILIATION_LIST_LIMIT).map((i) => ({
        id: i.id,
        fullNumber: i.fullNumber,
        tenantId: i.tenantId,
        tenantName: i.tenantName,
        total: round2(Number(i.total)),
        issuedAt: i.issuedAt.toISOString(),
      })),
    };
  }

  /**
   * `vatIncluded = false`: lo cobrado y devuelto se pasa a sin IVA (los cobros
   * llevan siempre el IVA) y lo facturado se cuenta por su base imponible.
   */
  async getOverview(monthsArg = 12, vatIncluded = true): Promise<AdminFinanceOverviewDto> {
    const months = Math.min(Math.max(Math.trunc(monthsArg) || 12, 1), 24);
    const now = new Date();
    const nowIdx = madridMonthIndex(now);
    const firstIdx = nowIdx - (months - 1);
    const from = monthIndexStart(firstIdx);
    const fromPrev = monthIndexStart(firstIdx - months);
    const fromLastYear = monthIndexStart(firstIdx - 12);
    const toLastYear = sameInstantLastYear(now);

    const [paying, pricing] = await Promise.all([
      currentMrrByTenant(this.admin),
      platformPricing(this.admin),
    ]);
    /** Importe con IVA de un cobro, o sin él si se pide. */
    const v = (n: number) => (vatIncluded ? n : chargedWithoutVat(n, pricing));
    const invoiceSum = (agg: { _sum: { total: unknown; baseAmount: unknown } }) =>
      Number((vatIncluded ? agg._sum.total : agg._sum.baseAmount) ?? 0);
    // Lo cobrado y lo devuelto, con la definición única de la plataforma
    // (`loadPlatformCash`): cada cobro en su fecha, cada devolución en la suya.
    const [
      cash,
      prevCash,
      lastYearCash,
      invoiceAgg,
      prevInvoices,
      lastYearInvoices,
      reconciliation,
      ai,
    ] = await Promise.all([
      loadPlatformCash(this.admin, from),
      loadPlatformCash(this.admin, fromPrev, from),
      loadPlatformCash(this.admin, fromLastYear, toLastYear),
      // Facturado neto con la regla común (la de «Facturas emitidas»): la
      // sustituida cuenta en su fecha, su sustitutiva solo la diferencia y los
      // abonos restan.
      platformInvoiceNetAggregate(this.admin, { issuedAt: { gte: from } }),
      platformInvoiceNetAggregate(this.admin, { issuedAt: { gte: fromPrev, lt: from } }),
      platformInvoiceNetAggregate(this.admin, {
        issuedAt: { gte: fromLastYear, lt: toLastYear },
      }),
      this.reconciliation(from),
      this.aiOverview([...paying.keys()]),
    ]);

    // Meses del periodo (para que la serie no tenga huecos).
    const emptySources = (): Record<AdminFinanceSource, number> => ({
      stripe: 0,
      sepa: 0,
      redsys: 0,
      manual: 0,
    });
    const monthMap = new Map<number, Record<AdminFinanceSource, number>>();
    const refundMap = new Map<number, number>();
    for (let i = 0; i < months; i++) {
      monthMap.set(firstIdx + i, emptySources());
      refundMap.set(firstIdx + i, 0);
    }

    const byProviderMap = new Map<string, { total: number; count: number }>();
    let disputedTotal = 0;
    for (const m of cash) {
      const amount = v(m.amount);
      const idx = madridMonthIndex(m.at);
      const slice = byProviderMap.get(m.provider) ?? { total: 0, count: 0 };
      if (m.kind === 'paid') {
        if (m.disputed) disputedTotal += v(m.remaining);
        const bucket = monthMap.get(idx);
        if (bucket) bucket[m.method] += amount;
        slice.total += amount;
        slice.count += 1;
      } else {
        if (refundMap.has(idx)) refundMap.set(idx, refundMap.get(idx)! + amount);
        slice.total -= amount;
      }
      byProviderMap.set(m.provider, slice);
    }
    const summary = summarizePlatformCash(cash, v);
    const prev = summarizePlatformCash(prevCash, v);
    const lastYear = summarizePlatformCash(lastYearCash, v);

    const monthly: AdminFinanceMonthDto[] = [...monthMap.entries()].map(([idx, b]) => {
      const gross = b.stripe + b.sepa + b.redsys + b.manual;
      const refunded = refundMap.get(idx) ?? 0;
      return {
        month: monthIndexLabel(idx),
        stripe: round2(b.stripe),
        sepa: round2(b.sepa),
        redsys: round2(b.redsys),
        manual: round2(b.manual),
        gross: round2(gross),
        refunded: round2(refunded),
        total: round2(gross - refunded),
      };
    });
    let addonsMrr = 0;
    for (const p of paying.values()) addonsMrr += p.addons;

    return {
      currency: 'EUR',
      collectedTotal: summary.net,
      grossTotal: summary.gross,
      refundedTotal: summary.refunded,
      disputedTotal: round2(disputedTotal),
      bySource: {
        stripe: summary.byMethod.stripe.net,
        sepa: summary.byMethod.sepa.net,
        redsys: summary.byMethod.redsys.net,
        manual: summary.byMethod.manual.net,
      },
      bySourceDetail: summary.byMethod,
      addonsMrr: round2(addonsMrr),
      invoicedTotal: round2(invoiceSum(invoiceAgg)),
      reconciliation,
      byProvider: [...byProviderMap.entries()]
        .map(([provider, v]) => ({ provider, total: round2(v.total), count: v.count }))
        .sort((a, b) => b.total - a.total),
      monthly,
      previous: {
        collectedTotal: prev.net,
        refundedTotal: prev.refunded,
        invoicedTotal: round2(invoiceSum(prevInvoices)),
      },
      lastYear: {
        collectedTotal: lastYear.net,
        refundedTotal: lastYear.refunded,
        invoicedTotal: round2(invoiceSum(lastYearInvoices)),
      },
      vatIncluded,
      ai,
    };
  }
}
