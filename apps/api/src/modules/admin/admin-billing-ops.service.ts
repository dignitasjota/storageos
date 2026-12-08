import { Injectable, NotFoundException } from '@nestjs/common';
import {
  ADMIN_CALENDAR_STATE_GROUP,
  RECEIVABLE_AGING_BUCKETS,
  receivableAgingBucket,
  summarizeThisMonth,
  waMeNumber,
} from '@storageos/shared';

import {
  chargedWithoutVat,
  COLLECTED_PAYMENT_STATUSES,
  financeSource,
  madridMonthIndex,
  monthIndexKey,
  monthIndexLongLabel,
  monthIndexStart,
  netPaid,
} from '../../common/saas-metrics';
import { addMonthsUtc } from '../billing-saas/platform-due';
import { readableCardError } from '../billing-saas/platform-dunning-message';
import {
  DUNNING_MARK_MANUAL,
  dunningPlanFor,
  isClaimable,
  loadDunningState,
} from '../billing-saas/platform-dunning-schedule';
import { PlatformPaymentPromisesService } from '../billing-saas/platform-payment-promises.service';
import { platformPricing } from '../billing-saas/platform-pricing';
import {
  autoChargeRetryFrom,
  nextAutoChargeRun,
} from '../billing-saas/platform-redsys/platform-redsys.service';
import {
  computeDues,
  DUE_SUBSCRIPTION_INCLUDE,
  maybeOwingWhere,
  type DueContext,
  type DueSubscriptionRow,
} from '../billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { SubscriptionDue } from '../billing-saas/platform-due';
import type { Prisma } from '@storageos/database';
import type {
  AdminCollectionsForecastBucketDto,
  AdminCollectionsForecastDto,
  AdminAccountEventDto,
  AdminBillingCalendarDto,
  AdminCalendarChargeDto,
  AdminCancelledDebtorDto,
  AdminChargeMethod,
  AdminDunningStepDto,
  AdminOverdueDto,
  AdminReceivableDto,
  AdminReceivableReminderKind,
  AdminReceivablesDto,
  AdminReceivableTenantDto,
  AdminScheduledChargeDto,
  AdminTenantAccountDto,
  AdminSubscriptionStateDto,
  AdminThisMonthDto,
  ReceivableAgingDto,
} from '@storageos/shared';

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** La misma carga que la deuda (`DUE_SUBSCRIPTION_INCLUDE`). */
const SUB_INCLUDE = DUE_SUBSCRIPTION_INCLUDE;
type SubRow = DueSubscriptionRow;

/** Último recordatorio enviado, en palabras. */
const REMINDER_LABEL: Record<string, string> = {
  reminder_1: 'Primer recordatorio',
  reminder_2: 'Segundo recordatorio',
  suspend: 'Aviso de suspensión',
  [DUNNING_MARK_MANUAL]: 'Recordatorio a mano',
};

const STEP_LABEL: Record<AdminDunningStepDto['step'], string> = {
  reminder_1: 'Primer recordatorio',
  reminder_2: 'Segundo recordatorio',
  suspend: 'Suspensión',
};

/**
 * Cambios que haría una acción sobre la suscripción (para la vista previa):
 * se aplican sobre una copia y se calcula el próximo cargo y la deuda.
 */
export interface SubscriptionStatePatch {
  tenantStatus?: string;
  billingExempt?: boolean;
  trialEndsAt?: Date | null;
  subStatus?: string;
  billingMode?: string;
  stripeSubscriptionId?: string | null;
  periodStart?: Date;
  periodEnd?: Date;
  plan?: { name: string; priceMonthly: number; priceYearly: number };
  /** Se da de baja: ningún cargo más. */
  noCharges?: boolean;
}

function asMethod(mode: string | null | undefined): AdminChargeMethod {
  return mode === 'stripe' || mode === 'sepa' || mode === 'redsys' ? mode : 'manual';
}

/**
 * Pagos de los tenants a TrasterOS para el super admin: estado de cuenta de
 * un tenant, cobros pendientes de todos y calendario de cobros. Solo lectura;
 * las acciones (registrar pago, cobrar un extra, suspender) usan los
 * endpoints de siempre.
 *
 * La deuda, la cuota y el ciclo salen de `computeSubscriptionDue` (la misma
 * definición que «Hoy», «En riesgo», la lista de Tenants, el correo de impago,
 * Redsys y la remesa SEPA).
 */
/** « (suspendido)» o « (cancelado)» para un extra que conserva su deuda. */
function addonState(a: { frozen?: boolean; cancelled?: boolean }): string {
  return a.cancelled ? ' (cancelado)' : a.frozen ? ' (suspendido)' : '';
}

/** Cómo se cobró un pago de la suscripción, en el estado de cuenta. */
const SAAS_PROVIDER_LABEL: Record<string, string> = {
  stripe: 'Stripe',
  sepa: 'Domiciliación SEPA',
  redsys: 'Tarjeta (Redsys)',
  bank_transfer: 'Transferencia',
  cash: 'Efectivo',
  paypal: 'PayPal',
  other: 'Otro',
};

@Injectable()
export class AdminBillingOpsService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly promises: PlatformPaymentPromisesService,
  ) {}

  // ------------------------------------------------------------- cargos

  /** Extras que se cobran aparte (pago manual), con su propia fecha. */
  private addonChargesOf(due: SubscriptionDue): AdminScheduledChargeDto[] {
    // También los suspendidos o cancelados con deuda: se ve y se cobra lo que deben.
    return (
      due.addons
        // Con la baja programada y nada que deber, ya no tiene más cobros.
        .filter(
          (a) => a.nextChargeAt && !(a.cancelAt && !a.overdue && a.nextChargeAt >= a.cancelAt),
        )
        .map((a) => ({
          date: a.nextChargeAt!.toISOString(),
          method: 'manual' as const,
          lines: [{ label: a.name, amount: a.monthly }],
          total: a.monthly,
          tenantAddonId: a.id,
          monthly: a.monthly,
          ...(a.overdue
            ? {
                overduePeriods: a.overdue.periods,
                overdueAmount: a.overdue.amount,
                overdueSince: a.overdue.since.toISOString(),
              }
            : {}),
        }))
    );
  }

  // ------------------------------------------------------------- cobrado

  /**
   * Cobrado neto entre dos momentos, con la regla del calendario: lo cobrado en
   * el periodo (aunque luego se devolviera) menos lo devuelto en él (reembolsos
   * y contracargos por su fecha; un adeudo SEPA devuelto, por la devolución de
   * su remesa). Sin pagos anulados. Lo usan el calendario y «Hoy».
   */
  async collectedBetween(
    from: Date,
    to: Date,
  ): Promise<{ paid: number; refunded: number; net: number }> {
    const [paid, refundedPayments, bounces] = await Promise.all([
      this.admin.tenantSubscriptionPayment.aggregate({
        where: {
          voidedAt: null,
          status: { in: ['paid', 'refunded', 'partially_refunded'] },
          paidAt: { gte: from, lt: to },
        },
        _sum: { amount: true },
      }),
      this.admin.tenantSubscriptionPayment.aggregate({
        where: {
          voidedAt: null,
          refundedAmount: { gt: 0 },
          refundedAt: { gte: from, lt: to },
          // El adeudo SEPA devuelto se cuenta por la devolución de su remesa.
          NOT: { sepaItems: { some: { itemStatus: 'bounced' } } },
        },
        _sum: { refundedAmount: true },
      }),
      this.admin.platformSepaRemittanceItem.aggregate({
        where: { itemStatus: 'bounced', bouncedAt: { gte: from, lt: to } },
        _sum: { amount: true },
      }),
    ]);
    const paidTotal = Number(paid._sum.amount ?? 0);
    const refundedTotal =
      Number(refundedPayments._sum.refundedAmount ?? 0) + (bounces._sum.amount ?? 0) / 100;
    return {
      paid: round2(paidTotal),
      refunded: round2(refundedTotal),
      net: round2(paidTotal - refundedTotal),
    };
  }

  /**
   * Pagos cobrados en `[from, to)` con su neto (cobrado − devuelto de ese
   * pago), sin las cuentas exentas: la regla de la caja del mes de Finanzas.
   */
  async collectedPayments(
    from: Date,
    to: Date,
  ): Promise<{ tenantId: string; method: AdminChargeMethod; net: number }[]> {
    const rows = await this.admin.tenantSubscriptionPayment.findMany({
      where: {
        status: { in: [...COLLECTED_PAYMENT_STATUSES] },
        paidAt: { gte: from, lt: to },
        tenant: { billingExempt: false },
      },
      select: { tenantId: true, provider: true, amount: true, refundedAmount: true },
    });
    return rows.map((p) => ({
      tenantId: p.tenantId,
      method: financeSource(p.provider),
      net: netPaid(p),
    }));
  }

  // ------------------------------------------------------------- deuda

  /** Deuda de la cuota con el escalado automático, para el panel. */
  private async overdueFor(
    subs: SubRow[],
    dues: Map<string, SubscriptionDue>,
  ): Promise<Map<string, AdminOverdueDto>> {
    const result = new Map<string, AdminOverdueDto>();
    const late = subs.filter((s) => dues.get(s.tenantId)?.overdue);
    if (late.length === 0) return result;
    const ids = late.map((s) => s.tenantId);
    const redsysIds = late
      .filter((s) => s.billingMode === 'redsys' || dues.get(s.tenantId)?.overdue?.redsysAttempts)
      .map((s) => s.tenantId);
    const [settings, states, promises, cards, lastAttempts] = await Promise.all([
      this.admin.platformDunningSettings.findFirst(),
      loadDunningState(this.admin, ids),
      this.promises.activeFor(ids),
      redsysIds.length
        ? this.admin.platformRedsysCard.findMany({
            where: { tenantId: { in: redsysIds } },
            select: { tenantId: true, lastError: true },
          })
        : [],
      redsysIds.length
        ? this.admin.platformRedsysOrder.findMany({
            where: { tenantId: { in: redsysIds }, kind: 'auto', status: 'failed' },
            orderBy: { createdAt: 'desc' },
            distinct: ['tenantId'],
            select: { tenantId: true, createdAt: true },
          })
        : [],
    ]);
    const cardErrorOf = new Map(cards.map((c) => [c.tenantId, c.lastError]));
    const lastAttemptOf = new Map(lastAttempts.map((o) => [o.tenantId, o.createdAt]));
    const now = new Date();
    for (const s of late) {
      const due = dues.get(s.tenantId)!;
      const o = due.overdue!;
      const steps: AdminDunningStepDto[] = [];
      // Los pasos solo significan algo si el escalado va a actuar: activado,
      // tenant operando (no suspendido) y con un impago que se reclama.
      if (settings?.enabled && s.tenant.status === 'active' && isClaimable(s, due)) {
        // El mismo calendario que usa el escalado (un paso por día, contando
        // desde que se activó, la devolución del adeudo o la reactivación).
        const plan = dunningPlanFor(
          settings,
          s,
          o,
          states.get(s.tenantId),
          now,
          promises.get(s.tenantId)?.until ?? null,
        );
        for (const p of plan.steps) {
          steps.push({
            step: p.step,
            label: STEP_LABEL[p.step],
            date: p.date.toISOString(),
            doneAt: p.doneAt?.toISOString() ?? null,
          });
        }
      }
      result.set(s.tenantId, {
        since: o.since.toISOString(),
        days: o.days,
        amount: o.amount,
        periods: o.periods,
        periodAmount: o.periodAmount,
        periodGross: o.periodGross,
        periodMonths: o.periodMonths,
        installments: o.installments.map((i) => ({
          date: i.date.toISOString(),
          amount: i.amount,
          inBank: i.inBank,
        })),
        pendingAmount: o.pendingAmount,
        collecting: o.collecting,
        coupon: due.coupon
          ? { code: due.coupon.code, remainingPeriods: due.coupon.remainingPeriods }
          : null,
        steps,
        sepaBounced: o.sepaBounced,
        sepaInProgress: o.collecting === 'sepa_bank' || o.installments.some((i) => i.inBank),
        ...(s.billingMode === 'redsys' || o.redsysAttempts > 0
          ? (() => {
              const last = lastAttemptOf.get(s.tenantId) ?? null;
              const retrying = o.collecting === 'redsys_retrying';
              return {
                redsysAttempts: o.redsysAttempts,
                cardError: readableCardError(cardErrorOf.get(s.tenantId) ?? null),
                // El mismo día y hora que pinta el calendario (la tarea diaria).
                nextRetryAt: retrying
                  ? nextAutoChargeRun(
                      last && o.redsysAttempts > 0 ? autoChargeRetryFrom(last) : now,
                    ).toISOString()
                  : null,
              };
            })()
          : {}),
      });
    }
    return result;
  }

  /** Promesa de pago vigente de un tenant. */
  private async promiseOf(tenantId: string, now: Date) {
    const p = (await this.promises.activeFor([tenantId])).get(tenantId);
    return p ? this.promises.toDto(p, now) : null;
  }

  // ------------------------------------------------------------- cuenta

  async account(tenantId: string, now = new Date()): Promise<AdminTenantAccountDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, status: true, billingExempt: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const yearAgo = new Date(now.getTime() - 365 * DAY);
    const [sub, payments, paid12m, invoices, bounces, sepaPending] = await Promise.all([
      this.admin.tenantSubscription.findUnique({ where: { tenantId }, include: SUB_INCLUDE }),
      this.admin.tenantSubscriptionPayment.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      // Pagado en 12 meses con todos los pagos (no solo los 40 que se enseñan).
      this.admin.tenantSubscriptionPayment.aggregate({
        where: {
          tenantId,
          status: { in: ['paid', 'refunded', 'partially_refunded'] },
          paidAt: { gte: yearAgo },
        },
        _sum: { amount: true, refundedAmount: true },
      }),
      this.admin.platformInvoice.findMany({
        where: { tenantId },
        select: {
          fullNumber: true,
          issuedAt: true,
          total: true,
          invoiceType: true,
          concept: true,
          planName: true,
        },
        orderBy: { issuedAt: 'desc' },
        take: 40,
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { tenantId, itemStatus: 'bounced' },
        select: { amount: true, bouncedAt: true, bounceReason: true },
        orderBy: { bouncedAt: 'desc' },
        take: 10,
      }),
      this.admin.platformSepaRemittanceItem.count({
        where: { tenantId, itemStatus: 'pending' },
      }),
    ]);

    const due = sub ? (await computeDues(this.admin, [sub], now)).dues.get(tenantId) : undefined;
    const overdue =
      sub && due
        ? (await this.overdueFor([sub], new Map([[tenantId, due]]))).get(tenantId)
        : undefined;

    const history: AdminAccountEventDto[] = [];
    for (const p of payments) {
      const method = SAAS_PROVIDER_LABEL[p.provider] ?? p.provider;
      // Un pago devuelto (en todo o en parte) sigue siendo un pago: se enseña
      // y, aparte, su devolución.
      const collected = ['paid', 'refunded', 'partially_refunded'].includes(p.status);
      if (collected && p.paidAt) {
        history.push({
          date: p.paidAt.toISOString(),
          kind: 'payment',
          label: p.description ?? `Pago${p.planName ? ` · ${p.planName}` : ''}`,
          amount: Number(p.amount),
          detail: [
            method,
            p.periodStart && p.periodEnd
              ? `${madridDay(p.periodStart)} → ${madridDay(p.periodEnd)}`
              : null,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      } else if (p.status === 'failed') {
        history.push({
          date: (p.firstFailedAt ?? p.createdAt).toISOString(),
          kind: 'failed',
          label: 'Cobro fallido',
          amount: Number(p.amount),
          detail: `${method}${p.failedAttempts > 1 ? ` · ${p.failedAttempts} intentos` : ''}`,
        });
      }
      if (Number(p.refundedAmount) > 0) {
        history.push({
          date: (p.refundedAt ?? p.updatedAt).toISOString(),
          kind: 'refund',
          label: p.disputedAt ? 'Contracargo' : 'Devolución',
          amount: -Number(p.refundedAmount),
          detail: p.disputeReason ?? method,
        });
      }
    }
    for (const i of invoices) {
      const credit = i.invoiceType.startsWith('R');
      history.push({
        date: i.issuedAt.toISOString(),
        kind: credit ? 'credit_note' : 'invoice',
        label: `${credit ? 'Rectificativa' : 'Factura'} ${i.fullNumber}`,
        amount: Number(i.total),
        detail: i.concept ?? (i.planName ? `Suscripción ${i.planName}` : null),
      });
    }
    for (const b of bounces) {
      if (!b.bouncedAt) continue;
      history.push({
        date: b.bouncedAt.toISOString(),
        kind: 'bounce',
        label: 'Adeudo SEPA devuelto',
        amount: -b.amount / 100,
        detail: b.bounceReason,
      });
    }
    history.sort((a, b) => b.date.localeCompare(a.date));

    const paidNet = Number(paid12m._sum.amount ?? 0) - Number(paid12m._sum.refundedAmount ?? 0);

    return {
      tenantStatus: tenant.status,
      subscriptionStatus: sub?.status ?? null,
      billingMode: sub ? asMethod(sub.billingMode) : null,
      billingExempt: tenant.billingExempt,
      ...(await platformPricing(this.admin).then((p) => ({
        pricesIncludeVat: p.includeVat,
        taxRate: p.taxRate,
      }))),
      cycle: due?.cycle ?? null,
      periodEnd: sub?.currentPeriodEnd.toISOString() ?? null,
      nextCharge:
        sub && due?.nextCharge
          ? {
              date: due.nextCharge.date.toISOString(),
              method: asMethod(sub.billingMode),
              lines: due.nextCharge.lines,
              total: due.nextCharge.total,
            }
          : null,
      addonCharges: due?.charging ? this.addonChargesOf(due) : [],
      overdue: overdue ?? null,
      cancelAt: due?.cancelAt?.toISOString() ?? null,
      cancelledDebt: cancelledDebtOf(sub),
      paid12m: round2(paidNet),
      sepaInProgress: sepaPending > 0,
      promise: await this.promiseOf(tenantId, now),
      coupon: sub?.coupon
        ? {
            code: sub.coupon.code,
            discountType: sub.coupon.discountType === 'fixed' ? 'fixed' : 'percentage',
            discountValue: Number(sub.coupon.discountValue),
            months: sub.couponMonths,
            endsAt: due?.coupon?.endsAt?.toISOString() ?? null,
            finished: !due?.coupon,
          }
        : null,
      history: history.slice(0, 40),
    };
  }

  /**
   * Estado de la suscripción de un tenant (o cómo quedaría con `patch`): plan,
   * estado, fin del periodo, próximo cargo de la cuota y deuda, con las mismas
   * reglas que el estado de cuenta.
   */
  async subscriptionState(
    tenantId: string,
    patch: SubscriptionStatePatch = {},
    now = new Date(),
  ): Promise<AdminSubscriptionStateDto> {
    const [tenant, row] = await Promise.all([
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, billingExempt: true, trialEndsAt: true, deletedAt: true },
      }),
      this.admin.tenantSubscription.findUnique({ where: { tenantId }, include: SUB_INCLUDE }),
    ]);
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const tenantStatus = patch.tenantStatus ?? tenant.status;
    const exempt = patch.billingExempt ?? tenant.billingExempt;
    const trialEndsAt = patch.trialEndsAt !== undefined ? patch.trialEndsAt : tenant.trialEndsAt;
    if (!row) {
      return {
        tenantStatus,
        subscriptionStatus: null,
        planName: null,
        billingMode: null,
        billingExempt: exempt,
        trialEndsAt: trialEndsAt?.toISOString() ?? null,
        periodEnd: null,
        nextCharge: null,
        debt: null,
      };
    }
    const sub: SubRow = {
      ...row,
      status: (patch.subStatus ?? row.status) as SubRow['status'],
      billingMode: patch.billingMode ?? row.billingMode,
      stripeSubscriptionId:
        patch.stripeSubscriptionId !== undefined
          ? patch.stripeSubscriptionId
          : row.stripeSubscriptionId,
      currentPeriodStart: patch.periodStart ?? row.currentPeriodStart,
      currentPeriodEnd: patch.periodEnd ?? row.currentPeriodEnd,
      plan: patch.plan
        ? ({
            name: patch.plan.name,
            priceMonthly: patch.plan.priceMonthly,
            priceYearly: patch.plan.priceYearly,
          } as unknown as SubRow['plan'])
        : row.plan,
      // Con otro plan, su precio de hoy (el congelado es el del plan actual).
      ...(patch.plan ? { planPriceMonthly: null, planPriceYearly: null } : {}),
      tenant: {
        ...row.tenant,
        status: tenantStatus as SubRow['tenant']['status'],
        billingExempt: exempt,
      },
    };
    const due = (await computeDues(this.admin, [sub], now)).dues.get(tenantId)!;
    const charge = patch.noCharges ? null : due.nextCharge;
    const overdue = patch.noCharges ? null : due.overdue;
    return {
      tenantStatus,
      subscriptionStatus: sub.status,
      planName: sub.plan.name,
      billingMode: sub.billingMode,
      billingExempt: exempt,
      trialEndsAt: trialEndsAt?.toISOString() ?? null,
      periodEnd: sub.currentPeriodEnd.toISOString(),
      nextCharge:
        charge && charge.total > 0
          ? { date: charge.date.toISOString(), amount: charge.total }
          : null,
      debt: overdue ? { amount: overdue.amount, since: overdue.since.toISOString() } : null,
    };
  }

  // ------------------------------------------------------------- pendientes

  async receivables(now = new Date()): Promise<AdminReceivablesDto> {
    const [subs, addonSubs, cancelled] = await Promise.all([
      this.admin.tenantSubscription.findMany({ where: maybeOwingWhere(now), include: SUB_INCLUDE }),
      // Suscripciones con algún extra aparte vencido (pago a mano o Stripe), o
      // con un extra suspendido o cancelado que conserva su deuda (decisión 9,
      // por la vía que sea).
      this.admin.tenantSubscription.findMany({
        where: {
          tenant: {
            deletedAt: null,
            billingExempt: false,
            status: { notIn: ['trial', 'cancelled'] },
          },
          OR: [
            {
              billingMode: { notIn: ['sepa', 'redsys'] },
              tenant: {
                subscriptionAddons: {
                  some: {
                    nextChargeAt: { lte: now },
                    suspendedAt: null,
                    billingMode: { not: 'stripe' },
                    addon: { isSystem: false },
                  },
                },
              },
            },
            {
              tenant: {
                subscriptionAddons: {
                  some: {
                    nextChargeAt: { lte: now },
                    suspendedAt: { not: null },
                    billingMode: { not: 'stripe' },
                    addon: { isSystem: false },
                  },
                },
              },
            },
          ],
        },
        include: SUB_INCLUDE,
      }),
      // Bajas con deuda (anotada al darse de baja).
      this.admin.tenantSubscription.findMany({
        where: {
          cancelledDebtAmount: { gt: 0 },
          tenant: { deletedAt: null, billingExempt: false, status: 'cancelled' },
        },
        include: { tenant: { select: { name: true, churnReason: true, canceledAt: true } } },
      }),
    ]);
    const byTenant = new Map<string, SubRow>();
    for (const s of [...subs, ...addonSubs]) byTenant.set(s.tenantId, s);
    const rows = [...byTenant.values()];
    const { ctx, dues } = await computeDues(this.admin, rows, now);
    const overdue = await this.overdueFor(rows, dues);
    const items: AdminReceivableDto[] = [];
    for (const s of rows) {
      const due = dues.get(s.tenantId)!;
      const cancelAt = due.cancelAt?.toISOString() ?? null;
      const o = overdue.get(s.tenantId);
      if (o) {
        items.push({
          tenantId: s.tenantId,
          tenantName: s.tenant.name,
          tenantStatus: s.tenant.status,
          kind: 'subscription',
          concept: `Cuota ${s.plan.name}${due.cycle === 'yearly' ? ' (anual)' : ''}`,
          amount: o.amount,
          method: asMethod(s.billingMode),
          since: o.since,
          days: o.days,
          overdue: o,
          tenantAddonId: null,
          periods: o.periods,
          cancelAt,
        });
      }
      for (const a of due.addons) {
        if (!a.overdue) continue;
        items.push({
          tenantId: s.tenantId,
          tenantName: s.tenant.name,
          tenantStatus: s.tenant.status,
          kind: 'addon',
          concept: `Extra ${a.name}${addonState(a)}`,
          amount: a.overdue.amount,
          method: 'manual',
          since: a.overdue.since.toISOString(),
          days: a.overdue.days,
          overdue: null,
          tenantAddonId: a.id,
          nextChargeAt: a.nextChargeAt?.toISOString() ?? null,
          periods: a.overdue.periods,
          cancelAt,
        });
      }
    }
    // Promesa de pago vigente de cada tenant (no se le reclama hasta su día).
    const promises = await this.promises.activeFor([...new Set(items.map((i) => i.tenantId))]);
    for (const i of items) {
      const p = promises.get(i.tenantId);
      i.promise = p ? this.promises.toDto(p, now) : null;
    }
    items.sort((a, b) => b.days - a.days || b.amount - a.amount);
    // Solo es impago lo que no está en el banco, no espera la remesa con el
    // mandato firmado ni se está cobrando ya con la tarjeta guardada.
    const total = items.reduce(
      (s, i) => s + (i.kind === 'subscription' ? (i.overdue?.pendingAmount ?? 0) : i.amount),
      0,
    );
    const cancelledWithDebt: AdminCancelledDebtorDto[] = cancelled
      .map((c) => {
        const debt = cancelledDebtOf(c);
        return debt
          ? {
              tenantId: c.tenantId,
              tenantName: c.tenant.name,
              churnReason: c.tenant.churnReason,
              canceledAt: c.tenant.canceledAt?.toISOString() ?? null,
              debt,
            }
          : null;
      })
      .filter((c): c is AdminCancelledDebtorDto => c !== null)
      .sort((a, b) => b.debt.amount - a.debt.amount);
    const grouped = await this.groupReceivables(rows, items, dues, ctx, now);
    return {
      total: round2(total),
      items,
      ...grouped,
      cancelledWithDebt,
      cancelledDebtTotal: round2(cancelledWithDebt.reduce((s, c) => s + c.debt.amount, 0)),
    };
  }

  /**
   * Cobros pendientes por tenant: la cuota y sus extras en una sola fila, con
   * el contacto del propietario, el último recordatorio, el paso del escalado,
   * las marcas (baja pedida, sin mandato, cobrándose, promesa de pago) y los
   * tramos de antigüedad (cada cuota y cada mes por su fecha; los suspendidos
   * aparte).
   */
  private async groupReceivables(
    rows: SubRow[],
    items: AdminReceivableDto[],
    dues: Map<string, SubscriptionDue>,
    ctx: DueContext,
    now: Date,
  ): Promise<Pick<AdminReceivablesDto, 'tenants' | 'activeTotal' | 'suspendedTotal' | 'aging'>> {
    const aging = Object.fromEntries(
      RECEIVABLE_AGING_BUCKETS.map((b) => [b, { amount: 0, count: 0 }]),
    ) as ReceivableAgingDto;
    const byTenant = new Map<string, AdminReceivableDto[]>();
    for (const i of items) byTenant.set(i.tenantId, [...(byTenant.get(i.tenantId) ?? []), i]);
    const ids = [...byTenant.keys()];
    if (ids.length === 0) return { tenants: [], activeTotal: 0, suspendedTotal: 0, aging };

    const [owners, tenants, reminders] = await Promise.all([
      this.admin.user.findMany({
        where: { tenantId: { in: ids }, role: 'owner', isActive: true },
        orderBy: { createdAt: 'asc' },
        select: { tenantId: true, fullName: true, email: true, phone: true },
      }),
      this.admin.tenant.findMany({
        where: { id: { in: ids } },
        select: { id: true, billingEmail: true, contactPhone: true, contactEmail: true },
      }),
      this.admin.platformDunningEvent.findMany({
        where: {
          tenantId: { in: ids },
          step: { in: ['reminder_1', 'reminder_2', 'suspend', DUNNING_MARK_MANUAL] },
        },
        orderBy: { sentAt: 'desc' },
        distinct: ['tenantId'],
        select: { tenantId: true, step: true, sentAt: true },
      }),
    ]);
    const ownerOf = new Map<string, (typeof owners)[number]>();
    for (const o of owners) if (!ownerOf.has(o.tenantId)) ownerOf.set(o.tenantId, o);
    const tenantOf = new Map(tenants.map((t) => [t.id, t]));
    const reminderOf = new Map(reminders.map((r) => [r.tenantId, r]));
    const rowOf = new Map(rows.map((r) => [r.tenantId, r]));

    let activeTotal = 0;
    let suspendedTotal = 0;
    const add = (days: number, amount: number) => {
      if (amount <= 0) return;
      const b = aging[receivableAgingBucket(days)];
      b.amount = round2(b.amount + amount);
      b.count += 1;
    };
    const daysSince = (d: Date) => Math.max(0, Math.floor((now.getTime() - d.getTime()) / DAY));

    const out: AdminReceivableTenantDto[] = [];
    for (const [tenantId, list] of byTenant) {
      const row = rowOf.get(tenantId)!;
      const due = dues.get(tenantId)!;
      const sub = list.find((i) => i.kind === 'subscription') ?? null;
      const pendingAmount = round2(
        list.reduce(
          (s, i) => s + (i.kind === 'subscription' ? (i.overdue?.pendingAmount ?? 0) : i.amount),
          0,
        ),
      );
      const suspended = row.tenant.status === 'suspended';
      if (suspended) suspendedTotal += pendingAmount;
      else {
        activeTotal += pendingAmount;
        // Antigüedad: cada cuota y cada mes por su fecha.
        const o = due.overdue;
        if (o && o.pendingAmount > 0) {
          const unpaid = o.installments.filter((x) => !x.inBank);
          const unpaidSum = round2(unpaid.reduce((s, x) => s + x.amount, 0));
          if (Math.abs(unpaidSum - o.pendingAmount) < 0.01) {
            for (const x of unpaid) add(daysSince(x.date), x.amount);
          } else {
            add(o.days, o.pendingAmount);
          }
        }
        for (const a of due.addons) {
          if (!a.overdue) continue;
          for (let m = 0; m < a.overdue.periods; m++) {
            add(daysSince(addMonthsUtc(a.overdue.since, m)), a.monthly);
          }
        }
      }

      const owner = ownerOf.get(tenantId);
      const t = tenantOf.get(tenantId);
      const phone = owner?.phone?.trim() || t?.contactPhone?.trim() || null;
      const email = owner?.email ?? t?.contactEmail ?? null;
      const billingEmail =
        t?.billingEmail && t.billingEmail.toLowerCase() !== email?.toLowerCase()
          ? t.billingEmail
          : null;
      const r = reminderOf.get(tenantId);
      const oldest = list.reduce((a, b) => (a.days >= b.days ? a : b));
      const steps = sub?.overdue?.steps ?? [];
      const nextStep = steps.find((s) => !s.doneAt);
      const lastDone = [...steps].reverse().find((s) => s.doneAt);
      const dunningStep = nextStep
        ? { label: nextStep.label, date: nextStep.date, done: false }
        : lastDone
          ? { label: lastDone.label, date: lastDone.doneAt!, done: true }
          : null;
      out.push({
        tenantId,
        tenantName: row.tenant.name,
        tenantStatus: row.tenant.status,
        method: sub?.method ?? list[0]!.method,
        amount: round2(list.reduce((s, i) => s + i.amount, 0)),
        pendingAmount,
        since: oldest.since,
        days: oldest.days,
        items: list,
        contact: {
          ownerName: owner?.fullName ?? null,
          email,
          phone,
          whatsapp: waMeNumber(phone),
          billingEmail,
        },
        lastReminder: r
          ? {
              at: r.sentAt.toISOString(),
              kind: (r.step === DUNNING_MARK_MANUAL
                ? 'manual'
                : r.step) as AdminReceivableReminderKind,
              label: REMINDER_LABEL[r.step] ?? r.step,
            }
          : null,
        dunningStep,
        cancelAt: due.cancelAt?.toISOString() ?? null,
        noMandate: row.billingMode === 'sepa' && !ctx.sepa.get(tenantId)?.mandateSigned,
        collecting: due.overdue?.collecting ?? null,
        // La promesa de pago vigente (la pone cada línea; es la misma del tenant).
        promise: list.find((i) => i.promise)?.promise ?? null,
      });
    }
    // Primero los que operan (de más antiguo a más reciente); los suspendidos al final.
    out.sort(
      (a, b) =>
        Number(a.tenantStatus === 'suspended') - Number(b.tenantStatus === 'suspended') ||
        b.days - a.days ||
        b.pendingAmount - a.pendingAmount,
    );
    return {
      tenants: out,
      activeTotal: round2(activeTotal),
      suspendedTotal: round2(suspendedTotal),
      aging,
    };
  }

  // ------------------------------------------------------------- calendario

  /**
   * Lo que se espera cobrar, lo que se está cobrando y lo vencido, de todas las
   * suscripciones, con la definición única de la deuda (`computeSubscriptionDue`:
   * ciclo guardado, cuota con los extras de su cargo, cupón vigente, bajas
   * pedidas o programadas, remesas SEPA y cobros de Redsys). Lo usan el
   * calendario, la previsión de Finanzas y la caja del mes: las tres cifras
   * cuadran entre sí, con «Cobros pendientes» y con el MRR.
   *
   * Cada cuota y cada extra cobrado aparte se repite cada mes o cada año hasta
   * `to` (o hasta la baja). Lo vencido sale siempre, aunque sea anterior a hoy.
   */
  private async projection(now: Date, to: Date): Promise<ProjectedCharge[]> {
    const [subs, pendingItems, redsysSettings] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: {
          status: { in: ['active', 'past_due', 'trial', 'expired'] },
          tenant: { deletedAt: null, billingExempt: false, status: { not: 'cancelled' } },
        },
        include: PROJECTION_INCLUDE,
      }),
      // Adeudos en una remesa sin confirmar: salen con la fecha de cargo de la
      // remesa (y su cuota no sale otra vez como prevista ni como vencida).
      this.admin.platformSepaRemittanceItem.findMany({
        where: { itemStatus: 'pending', tenant: { deletedAt: null, billingExempt: false } },
        select: {
          tenantId: true,
          amount: true,
          periodCovered: true,
          tenant: { select: { name: true } },
          remittance: { select: { collectionDate: true } },
        },
      }),
      this.admin.platformRedsysSettings.findFirst({
        select: { enabled: true, cardOnFileEnabled: true },
      }),
    ]);
    // El cobro automático con la tarjeta guardada solo pasa con el TPV activo
    // y el pago por referencia encendido (lo mismo que mira la tarea diaria).
    const redsysAuto = !!redsysSettings?.enabled && !!redsysSettings.cardOnFileEnabled;
    const { ctx, dues } = await computeDues(this.admin, subs, now);
    const out: ProjectedCharge[] = [];

    for (const item of pendingItems) {
      const date = item.remittance.collectionDate;
      if (date > to) continue;
      out.push({
        date,
        tenantId: item.tenantId,
        tenantName: item.tenant.name,
        method: 'sepa',
        concept: 'Adeudo SEPA en una remesa',
        amount: round2(item.amount / 100),
        state: 'in_remittance',
        detail: `Cuota del ${spanishDay(item.periodCovered)} · cargo el ${spanishDay(date)}`,
      });
    }

    for (const s of subs) {
      const due = dues.get(s.tenantId);
      if (!due || due.periodGross <= 0) continue;
      const method = asMethod(s.billingMode);
      const isStripe = s.billingMode === 'stripe' && !!s.stripeSubscriptionId;
      const sepa = ctx.sepa.get(s.tenantId);
      const redsys = ctx.redsys.get(s.tenantId);
      const autoCard = method === 'redsys' && redsysAuto && !!redsys?.hasCard;
      const inRemittance = (d: Date) =>
        method === 'sepa' &&
        pendingItems.some((i) => i.tenantId === s.tenantId && sameUtcDay(i.periodCovered, d));
      // Día en que de verdad se mueve el dinero: con la tarjeta guardada, la
      // primera pasada de la tarea diaria desde esa fecha.
      const chargeDay = (d: Date) => (autoCard ? nextAutoChargeRun(d) : d);
      const step = due.periodMonths;
      // Cuota a cuota (un extra pagado por adelantado no entra hasta su fecha).
      const scheduled = (i: number) => due.chargeSchedule?.[i];
      const discountAt = (i: number) =>
        scheduled(i)?.discount ??
        (due.coupon && (due.coupon.remainingPeriods == null || i < due.coupon.remainingPeriods)
          ? due.coupon.discountPerPeriod
          : 0);
      const amountAt = (i: number) =>
        round2((scheduled(i)?.gross ?? due.periodGross) - discountAt(i));
      const couponNote = (i: number) =>
        discountAt(i) > 0 ? `Cupón ${due.coupon!.code}: −${eurText(discountAt(i))}` : undefined;
      const planConcept = due.periodLines.map((l) => l.label).join(' + ');
      const base = {
        tenantId: s.tenantId,
        tenantName: s.tenant.name,
        method,
      };

      // ---- vencido (lo mismo que «Cobros pendientes»)
      const o = due.overdue;
      if (o) {
        const impago: typeof o.installments = [];
        o.installments.forEach((inst, i) => {
          if (inst.inBank) return; // sale con el adeudo de la remesa
          if (inst.awaitingRemittance) {
            // Mandato firmado y sin remesa de ese periodo: no es impago.
            out.push({
              ...base,
              date: inst.date,
              concept: planConcept,
              amount: inst.amount,
              state: 'pending_remittance',
              detail: `Vencía el ${spanishDay(inst.date)} · falta preparar la remesa`,
            });
            return;
          }
          if (
            (o.collecting === 'redsys_charging' || o.collecting === 'redsys_unanswered') &&
            i === 0
          ) {
            out.push({
              ...base,
              date: now,
              concept: planConcept,
              amount: inst.amount,
              state: 'charging',
              detail:
                o.collecting === 'redsys_unanswered'
                  ? 'Cobro con la tarjeta guardada sin respuesta del banco (revísalo en «Hoy»)'
                  : 'Cobro con la tarjeta guardada esperando la respuesta del banco',
            });
            return;
          }
          impago.push(inst);
        });
        let rest = impago;
        if (o.collecting === 'redsys_retrying' && autoCard && impago.length > 0) {
          const attempts = redsys?.attempts ?? [];
          const last = attempts.reduce<Date | null>(
            (m, a) => (!m || a.createdAt > m ? a.createdAt : m),
            null,
          );
          const from = last ? autoChargeRetryFrom(last) : impago[0]!.date;
          out.push({
            ...base,
            date: nextAutoChargeRun(from > now ? from : now),
            concept: planConcept,
            amount: impago[0]!.amount,
            state: 'retry',
            attempt: attempts.length + 1,
            parts: [{ date: impago[0]!.date, amount: impago[0]!.amount }],
            detail:
              attempts.length === 0
                ? `Vencía el ${spanishDay(impago[0]!.date)} · cobro automático con la tarjeta guardada`
                : `Vencía el ${spanishDay(impago[0]!.date)} · el intento anterior lo rechazó el banco`,
          });
          rest = impago.slice(1);
        }
        if (rest.length > 0) {
          out.push({
            ...base,
            date: rest[0]!.date,
            concept: `Cuota ${s.plan.name}${due.cycle === 'yearly' ? ' (anual)' : ''}`,
            amount: round2(rest.reduce((sum, x) => sum + x.amount, 0)),
            state: 'overdue',
            periods: rest.length,
            parts: rest.map((x) => ({ date: x.date, amount: x.amount })),
            detail: [
              `Sin cobrar desde el ${spanishDay(rest[0]!.date)}`,
              rest.length > 1 ? `${rest.length} cuotas` : null,
              isStripe ? 'Stripe lo reintenta' : null,
            ]
              .filter(Boolean)
              .join(' · '),
          });
        }
      }
      for (const a of due.addons) {
        if (!a.overdue) continue;
        out.push({
          ...base,
          method: 'manual',
          date: a.overdue.since,
          concept: `Extra ${a.name}${addonState(a)}`,
          amount: a.overdue.amount,
          state: 'overdue',
          periods: a.overdue.periods,
          parts: addonOverdueParts(a.overdue, a.monthly),
          detail: `Sin cobrar desde el ${spanishDay(a.overdue.since)}${
            a.overdue.periods > 1 ? ` · ${a.overdue.periods} meses` : ''
          }`,
        });
      }

      // ---- lo que viene
      const trial = s.tenant.status === 'trial' || s.status === 'trial';
      const firstIndex = o?.periods ?? 0;
      let first: Date | null = null;
      let firstState: AdminCalendarChargeDto['state'] = 'scheduled';
      let firstNote: string | undefined;
      if (due.charging) {
        first = isStripe
          ? // Stripe cobra en su fecha: el fin del periodo guardado lleva sumados
            // los días de crédito de los pagos a mano.
            new Date(s.currentPeriodEnd.getTime() - s.manualExtensionDays * DAY)
          : o
            ? addMonthsUtc(o.since, o.periods * step)
            : s.currentPeriodEnd;
      } else if (trial) {
        // Prueba que ya ha elegido cómo pagar: su primer cobro es seguro.
        const willCharge =
          (method === 'sepa' && !!sepa?.mandateSigned) ||
          (method === 'redsys' && !!redsys?.hasCard) ||
          isStripe;
        if (willCharge) {
          const end = s.tenant.trialEndsAt ?? s.currentPeriodEnd;
          first = end < now ? now : end;
          firstState = 'trial_end';
          firstNote =
            method === 'sepa'
              ? 'Fin de la prueba · primer cobro por SEPA'
              : method === 'redsys'
                ? 'Fin de la prueba · primer cobro con la tarjeta guardada'
                : 'Fin de la prueba · primer cobro por Stripe';
        }
      } else if (
        s.status === 'expired' &&
        method === 'sepa' &&
        sepa?.mandateSigned &&
        !inRemittance(s.currentPeriodEnd)
      ) {
        // Solo lectura domiciliado: la próxima remesa le cobra la cuota.
        out.push({
          ...base,
          date: s.currentPeriodEnd < now ? now : s.currentPeriodEnd,
          concept: planConcept,
          amount: amountAt(0),
          state: 'pending_remittance',
          detail: 'En solo lectura con el mandato firmado · entra en la próxima remesa',
        });
      }

      // Baja pedida, programada o al acabar el periodo de Stripe.
      const stopAt =
        due.cancelAt == null
          ? null
          : isStripe && s.cancelAtPeriodEnd && first && first < due.cancelAt
            ? first
            : due.cancelAt;
      if (first) {
        for (let i = 0; i < MAX_REPEATS; i++) {
          const d = addMonthsUtc(first, i * step);
          if (d > to) break;
          if (stopAt && d >= stopAt) break;
          if (d < now || inRemittance(d)) continue;
          const amount = amountAt(firstIndex + i);
          if (amount <= 0) continue;
          const isTrialEnd = i === 0 && firstState === 'trial_end';
          const detail = [isTrialEnd ? firstNote : null, couponNote(firstIndex + i)]
            .filter(Boolean)
            .join(' · ');
          out.push({
            ...base,
            date: chargeDay(d),
            concept: planConcept,
            amount,
            state: isTrialEnd ? 'trial_end' : 'scheduled',
            ...(detail ? { detail } : {}),
          });
        }
      }
      if (due.charging) {
        for (const a of due.addons) {
          // Suspendido o cancelado: debe lo que debía, pero no tiene más cobros.
          if (a.monthly <= 0 || a.frozen) continue;
          const start = a.overdue
            ? addMonthsUtc(a.overdue.since, a.overdue.periods)
            : a.nextChargeAt;
          if (!start) continue;
          for (let i = 0; i < MAX_REPEATS; i++) {
            const d = addMonthsUtc(start, i);
            if (d > to) break;
            if (stopAt && d >= stopAt) break;
            // Baja programada del extra: ningún mes desde la baja.
            if (a.cancelAt && d >= a.cancelAt) break;
            if (d < now) continue;
            out.push({
              ...base,
              method: 'manual',
              date: d,
              concept: `Extra ${a.name}`,
              amount: a.monthly,
              state: 'scheduled',
              detail: 'Se cobra aparte de la cuota',
            });
          }
        }
      }
      if (due.cancelAt && due.cancelAt >= now && due.cancelAt <= to && (due.charging || trial)) {
        out.push({
          ...base,
          date: due.cancelAt,
          concept: 'Baja prevista: no se le cobrará más',
          amount: amountAt(firstIndex),
          state: 'cancelling',
          detail: s.tenant.cancelScheduledAt
            ? 'Baja programada desde el panel'
            : s.cancelRequestedAt
              ? 'Baja pedida por el tenant'
              : 'Cancelada en Stripe al final del periodo',
        });
      }
    }
    return out;
  }

  /** Totales de una proyección (con IVA): lo que se espera, en curso y vencido. */
  private projectionTotals(rows: ProjectedCharge[]): {
    expected: number;
    collecting: number;
    overdue: number;
    expectedByMethod: Record<AdminChargeMethod, number>;
  } {
    const expectedByMethod: Record<AdminChargeMethod, number> = {
      stripe: 0,
      sepa: 0,
      redsys: 0,
      manual: 0,
    };
    let expected = 0;
    let collecting = 0;
    let overdue = 0;
    for (const r of rows) {
      const group = ADMIN_CALENDAR_STATE_GROUP[r.state];
      if (group === 'expected') {
        expected += r.amount;
        expectedByMethod[r.method] = round2(expectedByMethod[r.method] + r.amount);
      } else if (group === 'collecting') collecting += r.amount;
      else if (group === 'overdue') overdue += r.amount;
    }
    return {
      expected: round2(expected),
      collecting: round2(collecting),
      overdue: round2(overdue),
      expectedByMethod,
    };
  }

  async calendar(
    days: number,
    pastDays: number,
    now = new Date(),
  ): Promise<AdminBillingCalendarDto> {
    const from = new Date(now.getTime() - pastDays * DAY);
    const to = new Date(now.getTime() + days * DAY);
    const [pricing, projected, payments, bounces, redsysFailed, collectedNet] = await Promise.all([
      platformPricing(this.admin),
      this.projection(now, to),
      // Pagos: cobrados, devueltos (en todo o en parte) y fallidos del periodo.
      this.admin.tenantSubscriptionPayment.findMany({
        where: {
          voidedAt: null,
          OR: [
            {
              status: { in: ['paid', 'refunded', 'partially_refunded'] },
              paidAt: { gte: from, lt: now },
            },
            { refundedAmount: { gt: 0 }, refundedAt: { gte: from, lt: now } },
            { firstFailedAt: { gte: from, lt: now } },
            { status: 'failed', firstFailedAt: null, createdAt: { gte: from, lt: now } },
          ],
        },
        include: { tenant: { select: { name: true } } },
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { itemStatus: 'bounced', bouncedAt: { gte: from, lt: now } },
        include: { tenant: { select: { name: true } } },
      }),
      // Rechazos del cobro automático con la tarjeta guardada (no dejan pago).
      this.admin.platformRedsysOrder.findMany({
        where: { kind: 'auto', status: 'failed', createdAt: { gte: from, lt: now } },
        include: { tenant: { select: { name: true } } },
      }),
      // Los totales, con la misma regla que «Cobrado 7 días» de «Hoy».
      this.collectedBetween(from, now),
    ]);
    const charges: AdminCalendarChargeDto[] = projected.map(toChargeDto);
    const totals = this.projectionTotals(projected);

    // Un adeudo SEPA devuelto también deja su pago con lo devuelto: sale una
    // vez, como «Devuelto» de la remesa.
    const bouncedPaymentIds = new Set(
      (
        await this.admin.platformSepaRemittanceItem.findMany({
          where: {
            itemStatus: 'bounced',
            paymentId: { in: payments.filter((p) => p.refundedAt).map((p) => p.id) },
          },
          select: { paymentId: true },
        })
      ).map((i) => i.paymentId),
    );
    const inPast = (d: Date | null): d is Date => !!d && d >= from && d < now;
    for (const p of payments) {
      const method = asMethod(p.provider);
      const concept = paymentConcept(p.description, p.planName);
      if (['paid', 'refunded', 'partially_refunded'].includes(p.status) && inPast(p.paidAt)) {
        charges.push({
          date: p.paidAt.toISOString(),
          tenantId: p.tenantId,
          tenantName: p.tenant.name,
          method,
          concept,
          amount: Number(p.amount),
          state: 'paid',
          ...(p.status !== 'paid' ? { detail: 'Devuelto después, en todo o en parte' } : {}),
        });
      }
      if (Number(p.refundedAmount) > 0 && inPast(p.refundedAt) && !bouncedPaymentIds.has(p.id)) {
        charges.push({
          date: p.refundedAt.toISOString(),
          tenantId: p.tenantId,
          tenantName: p.tenant.name,
          method,
          concept: `${p.disputedAt ? 'Contracargo' : 'Devolución'}: ${concept}`,
          amount: Number(p.refundedAmount),
          state: 'refunded',
          ...(p.disputeReason ? { detail: p.disputeReason } : {}),
        });
      }
      const failedAt = p.firstFailedAt ?? (p.status === 'failed' ? p.createdAt : null);
      if (inPast(failedAt)) {
        charges.push({
          date: failedAt.toISOString(),
          tenantId: p.tenantId,
          tenantName: p.tenant.name,
          method,
          concept,
          amount: Number(p.amount),
          state: 'failed',
          detail: [
            p.failedAttempts > 1 ? `${p.failedAttempts} intentos` : null,
            p.recoveredAt ? 'Cobrado después' : null,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      }
    }
    for (const r of redsysFailed) {
      charges.push({
        date: r.createdAt.toISOString(),
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        method: 'redsys',
        concept: 'Cobro automático con la tarjeta guardada',
        amount: round2(r.amountCents / 100),
        state: 'failed',
        detail: `Rechazado por el banco${r.dsResponse ? ` (código ${r.dsResponse})` : ''}`,
      });
    }
    for (const b of bounces) {
      charges.push({
        date: b.bouncedAt!.toISOString(),
        tenantId: b.tenantId,
        tenantName: b.tenant.name,
        method: 'sepa',
        concept: 'Adeudo SEPA devuelto',
        amount: round2(b.amount / 100),
        state: 'bounced',
        ...(b.bounceReason ? { detail: b.bounceReason } : {}),
      });
    }
    charges.sort((a, b) => a.date.localeCompare(b.date));

    return {
      from: from.toISOString(),
      to: to.toISOString(),
      pricesIncludeVat: pricing.includeVat,
      charges,
      scheduledByMethod: totals.expectedByMethod,
      totals: {
        expected: totals.expected,
        collecting: totals.collecting,
        overdue: totals.overdue,
        collected: collectedNet.net,
        refunded: collectedNet.refunded,
      },
    };
  }

  // ------------------------------------------------------------- este mes

  /**
   * «Este mes» de Métricas: lo que toca cobrar en el mes natural en curso (hora
   * de España). Los cargos salen de la misma proyección que el calendario y la
   * caja del mes (`projection` hasta fin de mes) y lo cobrado, de la misma regla
   * que la caja del mes (`collectedPayments`); lo vencido de meses anteriores
   * va aparte. Con `vatIncluded = false`, todo sin IVA (los cobros llevan
   * siempre el IVA).
   */
  async thisMonth(now = new Date(), vatIncluded = true): Promise<AdminThisMonthDto> {
    const idx = madridMonthIndex(now);
    const start = monthIndexStart(idx);
    const end = monthIndexStart(idx + 1);
    const [pricing, rows, payments] = await Promise.all([
      platformPricing(this.admin),
      this.projection(now, new Date(end.getTime() - 1)),
      this.collectedPayments(start, end),
    ]);
    const summary = summarizeThisMonth(
      rows,
      payments.map((p) => ({ method: p.method, amount: p.net })),
      start,
      vatIncluded ? undefined : (n) => chargedWithoutVat(n, pricing),
    );
    return {
      label: monthIndexLongLabel(idx),
      month: monthIndexKey(idx),
      vatIncluded,
      pricesIncludeVat: pricing.includeVat,
      ...summary,
    };
  }

  // ------------------------------------------------------------- previsión

  /**
   * Lo que se espera cobrar (con IVA) entre `now` y `to` —lo previsto y lo que
   * ya está en el banco o cobrándose— y lo vencido sin cobrar (el total de
   * «Cobros pendientes»). Lo usa la caja del mes de Finanzas.
   */
  async expectedBetween(now: Date, to: Date): Promise<{ total: number; overdue: number }> {
    const t = this.projectionTotals(await this.projection(now, to));
    return { total: round2(t.expected + t.collecting), overdue: t.overdue };
  }

  /**
   * Previsión de Finanzas: lo que se espera cobrar en los próximos 30, 60 y 90
   * días por forma de cobro (lo mismo que el calendario llama «Previsto»: con
   * 30 días, la misma cifra), lo vencido sin cobrar (lo de «Cobros
   * pendientes»), lo que ya está en una remesa SEPA o cobrándose con la tarjeta
   * (aparte, sin sumarlo en los tramos) y las tarjetas con el último cobro
   * automático rechazado.
   */
  async collectionsForecast(now = new Date()): Promise<AdminCollectionsForecastDto> {
    const to = new Date(now.getTime() + 90 * DAY);
    const ranges = [
      { label: 'Próximos 30 días', fromDays: 0, toDays: 30 },
      { label: 'De 31 a 60 días', fromDays: 31, toDays: 60 },
      { label: 'De 61 a 90 días', fromDays: 61, toDays: 90 },
    ];
    const buckets: AdminCollectionsForecastBucketDto[] = ranges.map((r) => ({
      ...r,
      byMethod: { stripe: 0, sepa: 0, redsys: 0, manual: 0 },
      total: 0,
      count: 0,
    }));
    const [pricing, rows, cardIssues] = await Promise.all([
      platformPricing(this.admin),
      this.projection(now, to),
      this.admin.platformRedsysCard.count({
        where: {
          lastError: { not: null },
          tenant: {
            deletedAt: null,
            billingExempt: false,
            status: { not: 'cancelled' },
            subscription: { billingMode: 'redsys' },
          },
        },
      }),
    ]);
    const sum = (list: ProjectedCharge[]) => ({
      total: round2(list.reduce((s, r) => s + r.amount, 0)),
      count: list.length,
    });
    for (const c of rows) {
      if (ADMIN_CALENDAR_STATE_GROUP[c.state] !== 'expected') continue;
      // Lo que ya tocaba (pendiente de remesa) cuenta hoy. Tramos de 30 días
      // justos: el primero acaba donde acaba el calendario de 30 días.
      const at = Math.max(c.date.getTime(), now.getTime());
      const idx = at <= now.getTime() + 30 * DAY ? 0 : at <= now.getTime() + 60 * DAY ? 1 : 2;
      const b = buckets[idx]!;
      b.byMethod[c.method] = round2(b.byMethod[c.method] + c.amount);
      b.total = round2(b.total + c.amount);
      b.count += 1;
    }
    const overdue = rows.filter((r) => ADMIN_CALENDAR_STATE_GROUP[r.state] === 'overdue');
    return {
      pricesIncludeVat: pricing.includeVat,
      buckets,
      overdue: {
        total: this.projectionTotals(rows).overdue,
        count: new Set(overdue.map((r) => r.tenantId)).size,
      },
      inSepaRemittance: sum(rows.filter((r) => r.state === 'in_remittance')),
      redsysCharging: sum(rows.filter((r) => r.state === 'charging')),
      cardIssues,
    };
  }
}

/** Un cargo calculado (con la fecha como `Date`). */
interface ProjectedCharge extends Omit<AdminCalendarChargeDto, 'date'> {
  date: Date;
  /**
   * Vencidos: cada cuota o mes con el día en que vencía (solo para repartir
   * lo vencido por meses en «Este mes»; no sale en el calendario).
   */
  parts?: { date: Date; amount: number }[];
}

/** Los meses vencidos de un extra cobrado aparte, cada uno con su fecha. */
function addonOverdueParts(
  o: { since: Date; periods: number; amount: number },
  monthly: number,
): { date: Date; amount: number }[] {
  const parts: { date: Date; amount: number }[] = [];
  let left = o.amount;
  for (let m = 0; m < o.periods; m++) {
    // El último mes se lleva lo que quede (por si el total no es periodos × cuota).
    const amount = m === o.periods - 1 ? round2(left) : Math.min(monthly, left);
    parts.push({ date: addMonthsUtc(o.since, m), amount });
    left = round2(left - amount);
  }
  return parts;
}

/** Tope de repeticiones de una cuota en el horizonte (un año y pico de meses). */
const MAX_REPEATS = 400;

/** La carga de la deuda y, además, cuándo acaba la prueba. */
const PROJECTION_INCLUDE = {
  ...DUE_SUBSCRIPTION_INCLUDE,
  tenant: {
    select: { ...DUE_SUBSCRIPTION_INCLUDE.tenant.select, trialEndsAt: true },
  },
} satisfies Prisma.TenantSubscriptionInclude;

function toChargeDto(c: ProjectedCharge): AdminCalendarChargeDto {
  const { parts: _parts, ...rest } = c;
  return { ...rest, date: c.date.toISOString() };
}

function sameUtcDay(a: Date, b: Date): boolean {
  return a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
}

/** «3/12/2026» en hora de España. */
function spanishDay(d: Date): string {
  const [y, m, day] = madridDay(d).split('-');
  return `${Number(day)}/${Number(m)}/${y}`;
}

/** «1.234,50 €». */
function eurText(n: number): string {
  const [int, dec] = Math.abs(n).toFixed(2).split('.') as [string, string];
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec} €`;
}

/** Concepto de un pago para el calendario («Extra: X» o el antiguo «Add-on: X» → «Extra X»). */
function paymentConcept(description: string | null, planName: string | null): string {
  if (description) return description.replace(/^(?:Extra|Add-on):\s*/i, 'Extra ');
  return planName ? `Cuota ${planName}` : 'Pago';
}

/** Día en hora de España («2026-11-30»). */
function madridDay(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/** Deuda anotada al darse de baja (null si se fue sin deber). */
function cancelledDebtOf(
  sub: {
    cancelledDebtAmount: unknown;
    cancelledDebtPeriods: number | null;
    cancelledDebtSince: Date | null;
    currentPeriodEnd: Date;
  } | null,
): AdminTenantAccountDto['cancelledDebt'] {
  const amount = Number(sub?.cancelledDebtAmount ?? 0);
  if (!sub || !(amount > 0)) return null;
  return {
    amount: round2(amount),
    periods: sub.cancelledDebtPeriods ?? 1,
    since: (sub.cancelledDebtSince ?? sub.currentPeriodEnd).toISOString(),
  };
}
