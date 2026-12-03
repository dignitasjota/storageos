import { Injectable, NotFoundException } from '@nestjs/common';

import { addMonthsUtc, computeSubscriptionDue } from '../billing-saas/platform-due';
import { platformPricing, type PlatformPricing } from '../billing-saas/platform-pricing';
import {
  AUTO_CHARGE_MAX_ATTEMPTS,
  AUTO_CHARGE_RETRY_DAYS,
} from '../billing-saas/platform-redsys/platform-redsys.service';
import {
  computeDues,
  DUE_SUBSCRIPTION_INCLUDE,
  maybeOwingWhere,
  type DueSubscriptionRow,
} from '../billing-saas/subscription-due.loader';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { SubscriptionDue } from '../billing-saas/platform-due';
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
  AdminReceivablesDto,
  AdminScheduledChargeDto,
  AdminTenantAccountDto,
  AdminSubscriptionStateDto,
} from '@storageos/shared';

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** La misma carga que la deuda (`DUE_SUBSCRIPTION_INCLUDE`). */
const SUB_INCLUDE = DUE_SUBSCRIPTION_INCLUDE;
type SubRow = DueSubscriptionRow;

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
@Injectable()
export class AdminBillingOpsService {
  constructor(private readonly admin: PrismaAdminService) {}

  // ------------------------------------------------------------- cargos

  /** Ciclo de cobro (el guardado; SEPA y Redsys, mensual). */
  private cycleOf(sub: SubRow): 'monthly' | 'yearly' {
    return this.dueWithoutContext(sub, new Date(), null).cycle;
  }

  /**
   * Deuda calculada sin cupón ni remesas (para el calendario, que no las
   * carga). Lo de cobros y cuentas usa `computeDues`.
   */
  private dueWithoutContext(
    sub: SubRow,
    now: Date,
    pricing: PlatformPricing | null,
  ): SubscriptionDue {
    return computeSubscriptionDue(
      {
        tenant: sub.tenant,
        status: sub.status,
        billingMode: sub.billingMode,
        billingCycle: sub.billingCycle,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        currentPeriodStart: sub.currentPeriodStart,
        currentPeriodEnd: sub.currentPeriodEnd,
        manualExtensionDays: sub.manualExtensionDays,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        cancelRequestedAt: sub.cancelRequestedAt,
        plan: sub.plan,
        addons: sub.tenant.subscriptionAddons.map((a) => ({
          id: a.id,
          name: a.addon.name,
          priceMonthly: a.priceMonthly,
          quantity: a.quantity,
          billingMode: a.billingMode,
          nextChargeAt: a.nextChargeAt,
          suspendedAt: a.suspendedAt,
          isSystem: a.addon.isSystem,
        })),
      },
      now,
      pricing ?? { includeVat: true, taxRate: 21 },
    );
  }

  /** Cuota del plan al final del periodo (con los extras que van con ella). */
  private planCharge(sub: SubRow, pricing: PlatformPricing): AdminScheduledChargeDto {
    const due = this.dueWithoutContext(sub, new Date(), pricing);
    return {
      date: sub.currentPeriodEnd.toISOString(),
      method: asMethod(sub.billingMode),
      lines: due.periodLines,
      total: due.periodGross,
    };
  }

  /** Extras que se cobran aparte (pago manual), con su propia fecha. */
  private separateAddonCharges(sub: SubRow, pricing: PlatformPricing): AdminScheduledChargeDto[] {
    return this.addonChargesOf(this.dueWithoutContext(sub, new Date(), pricing));
  }

  private addonChargesOf(due: SubscriptionDue): AdminScheduledChargeDto[] {
    return due.addons
      .filter((a) => a.nextChargeAt)
      .map((a) => ({
        date: a.nextChargeAt!.toISOString(),
        method: 'manual' as const,
        lines: [{ label: a.name, amount: a.monthly }],
        total: a.monthly,
        ...(a.overdue
          ? { overduePeriods: a.overdue.periods, overdueAmount: a.overdue.amount }
          : {}),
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
    const [settings, events] = await Promise.all([
      this.admin.platformDunningSettings.findFirst(),
      this.admin.platformDunningEvent.findMany({ where: { tenantId: { in: ids } } }),
    ]);
    for (const s of late) {
      const due = dues.get(s.tenantId)!;
      const o = due.overdue!;
      const steps: AdminDunningStepDto[] = [];
      if (settings?.enabled) {
        const thresholds: [AdminDunningStepDto['step'], number][] = [
          ['reminder_1', settings.reminder1Days],
          ['reminder_2', settings.reminder2Days],
          ['suspend', settings.suspendDays],
        ];
        for (const [step, d] of thresholds) {
          const done = events.find(
            (e) =>
              e.tenantId === s.tenantId &&
              e.step === step &&
              // El escalado guarda cada paso con el fin del periodo.
              e.periodEnd.getTime() === s.currentPeriodEnd.getTime(),
          );
          steps.push({
            step,
            label: STEP_LABEL[step],
            date: new Date(o.since.getTime() + d * DAY).toISOString(),
            doneAt: done?.sentAt.toISOString() ?? null,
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
      });
    }
    return result;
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
      const method =
        p.provider === 'stripe' ? 'Stripe' : p.provider === 'sepa' ? 'SEPA' : p.provider;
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
      pricesIncludeVat: (await platformPricing(this.admin)).includeVat,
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
      // Suscripciones con algún extra aparte vencido (pago a mano o Stripe).
      this.admin.tenantSubscription.findMany({
        where: {
          billingMode: { notIn: ['sepa', 'redsys'] },
          tenant: {
            deletedAt: null,
            billingExempt: false,
            status: { notIn: ['trial', 'cancelled'] },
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
    const { dues } = await computeDues(this.admin, rows, now);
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
          concept: `Extra ${a.name}`,
          amount: a.overdue.amount,
          method: 'manual',
          since: a.overdue.since.toISOString(),
          days: a.overdue.days,
          overdue: null,
          tenantAddonId: a.id,
          periods: a.overdue.periods,
          cancelAt,
        });
      }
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
    return {
      total: round2(total),
      items,
      cancelledWithDebt,
      cancelledDebtTotal: round2(cancelledWithDebt.reduce((s, c) => s + c.debt.amount, 0)),
    };
  }

  // ------------------------------------------------------------- calendario

  async calendar(
    days: number,
    pastDays: number,
    now = new Date(),
  ): Promise<AdminBillingCalendarDto> {
    const from = new Date(now.getTime() - pastDays * DAY);
    const to = new Date(now.getTime() + days * DAY);
    const pricing = await platformPricing(this.admin);
    const charges: AdminCalendarChargeDto[] = [];

    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        status: 'active',
        tenant: { deletedAt: null, billingExempt: false, status: 'active' },
        OR: [
          { currentPeriodEnd: { gte: now, lte: to } },
          {
            tenant: {
              subscriptionAddons: {
                some: { suspendedAt: null, nextChargeAt: { gte: now, lte: to } },
              },
            },
          },
        ],
      },
      include: SUB_INCLUDE,
    });
    for (const s of subs) {
      if (s.currentPeriodEnd >= now && s.currentPeriodEnd <= to) {
        const c = this.planCharge(s, pricing);
        charges.push({
          date: c.date,
          tenantId: s.tenantId,
          tenantName: s.tenant.name,
          method: c.method,
          concept: c.lines.map((l) => l.label).join(' + '),
          amount: c.total,
          state: 'scheduled',
        });
      }
      for (const c of this.separateAddonCharges(s, pricing)) {
        const d = new Date(c.date);
        if (d < now || d > to) continue;
        charges.push({
          date: c.date,
          tenantId: s.tenantId,
          tenantName: s.tenant.name,
          method: 'manual',
          concept: c.lines[0]!.label,
          amount: c.total,
          state: 'scheduled',
        });
      }
    }

    const [payments, bounces] = await Promise.all([
      this.admin.tenantSubscriptionPayment.findMany({
        where: {
          OR: [
            { status: 'paid', paidAt: { gte: from, lt: now } },
            { status: 'failed', createdAt: { gte: from, lt: now } },
          ],
        },
        include: { tenant: { select: { name: true } } },
      }),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { itemStatus: 'bounced', bouncedAt: { gte: from, lt: now } },
        include: { tenant: { select: { name: true } } },
      }),
    ]);
    for (const p of payments) {
      charges.push({
        date: (p.status === 'paid' ? p.paidAt! : p.createdAt).toISOString(),
        tenantId: p.tenantId,
        tenantName: p.tenant.name,
        method: asMethod(p.provider),
        concept: p.description ?? (p.planName ? `Cuota ${p.planName}` : 'Pago'),
        amount: Number(p.amount),
        state: p.status === 'paid' ? 'paid' : 'failed',
      });
    }
    // Cobros con la tarjeta guardada rechazados: el siguiente reintento (cada
    // 2 días, hasta 3 intentos por periodo).
    const retrySubs = await this.admin.tenantSubscription.findMany({
      where: {
        billingMode: 'redsys',
        status: { in: ['active', 'past_due'] },
        currentPeriodEnd: { lte: now },
        tenant: { deletedAt: null, billingExempt: false, platformRedsysCard: { isNot: null } },
      },
      include: SUB_INCLUDE,
    });
    for (const s of retrySubs) {
      const attempts = await this.admin.platformRedsysOrder.findMany({
        where: {
          tenantId: s.tenantId,
          kind: 'auto',
          createdAt: { gte: new Date(s.currentPeriodEnd.getTime() - DAY) },
        },
        orderBy: { createdAt: 'desc' },
        select: { status: true, createdAt: true },
      });
      if (attempts.length === 0 || attempts.length >= AUTO_CHARGE_MAX_ATTEMPTS) continue;
      if (attempts.some((a) => a.status === 'charging' || a.status === 'paid')) continue;
      const next = new Date(attempts[0]!.createdAt.getTime() + AUTO_CHARGE_RETRY_DAYS * DAY);
      if (next > to) continue;
      const c = this.planCharge(s, pricing);
      charges.push({
        date: (next < now ? now : next).toISOString(),
        tenantId: s.tenantId,
        tenantName: s.tenant.name,
        method: 'redsys',
        concept: `Reintento del cobro con tarjeta: ${c.lines.map((l) => l.label).join(' + ')}`,
        amount: c.total,
        state: 'retry',
        attempt: attempts.length + 1,
      });
    }
    for (const b of bounces) {
      charges.push({
        date: b.bouncedAt!.toISOString(),
        tenantId: b.tenantId,
        tenantName: b.tenant.name,
        method: 'sepa',
        concept: `Adeudo devuelto${b.bounceReason ? ` (${b.bounceReason})` : ''}`,
        amount: b.amount / 100,
        state: 'bounced',
      });
    }
    charges.sort((a, b) => a.date.localeCompare(b.date));

    const scheduledByMethod: Record<AdminChargeMethod, number> = {
      stripe: 0,
      sepa: 0,
      redsys: 0,
      manual: 0,
    };
    for (const c of charges) {
      if (c.state === 'scheduled')
        scheduledByMethod[c.method] = round2(scheduledByMethod[c.method] + c.amount);
    }
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      pricesIncludeVat: pricing.includeVat,
      charges,
      scheduledByMethod,
    };
  }

  // ------------------------------------------------------------- previsión

  /**
   * Lo que se espera cobrar en los próximos 30, 60 y 90 días por forma de cobro:
   * cada cuota (y extra cobrado aparte) se repite cada mes o cada año desde su
   * próxima fecha. Aparte, lo vencido sin cobrar, lo que ya va en una remesa
   * SEPA y las tarjetas de Redsys con el último cobro rechazado.
   */
  /**
   * Cargos previstos (con IVA) entre `now` y `to`: la cuota de cada suscripción
   * activa en su fecha de renovación (y las siguientes) y los extras que se
   * cobran aparte.
   */
  private async upcomingCharges(
    now: Date,
    to: Date,
    pricing: PlatformPricing,
  ): Promise<{ date: Date; method: AdminChargeMethod; amount: number }[]> {
    const out: { date: Date; method: AdminChargeMethod; amount: number }[] = [];
    const add = (date: Date, method: AdminChargeMethod, amount: number) => {
      if (amount <= 0 || date < now || date > to) return;
      out.push({ date, method, amount });
    };
    /** Repite un cargo cada `stepMonths` desde `first` hasta el horizonte. */
    const repeat = (first: Date, stepMonths: number, fn: (d: Date) => void) => {
      // Siempre desde la primera fecha: un 31 de enero sigue el 28 de febrero y
      // el 31 de marzo (antes saltaba al 3 de marzo y se comía febrero).
      for (let i = 0; i < 24; i++) {
        const d = addMonthsUtc(first, i * stepMonths);
        if (d > to) break;
        fn(d);
      }
    };
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        status: 'active',
        tenant: { deletedAt: null, billingExempt: false, status: 'active' },
      },
      include: SUB_INCLUDE,
    });
    for (const s of subs) {
      const charge = this.planCharge(s, pricing);
      const step = this.cycleOf(s) === 'yearly' ? 12 : 1;
      if (s.currentPeriodEnd >= now) {
        repeat(s.currentPeriodEnd, step, (d) => add(d, charge.method, charge.total));
      }
      for (const c of this.separateAddonCharges(s, pricing)) {
        const first = new Date(c.date);
        if (first >= now) repeat(first, 1, (d) => add(d, 'manual', c.total));
      }
    }
    return out;
  }

  /** Lo que se espera cobrar (con IVA) entre `now` y `to`, y lo vencido sin cobrar. */
  async expectedBetween(now: Date, to: Date): Promise<{ total: number; overdue: number }> {
    const pricing = await platformPricing(this.admin);
    const [charges, receivables] = await Promise.all([
      this.upcomingCharges(now, to, pricing),
      this.receivables(now),
    ]);
    return {
      total: round2(charges.reduce((s, c) => s + c.amount, 0)),
      overdue: receivables.total,
    };
  }

  async collectionsForecast(now = new Date()): Promise<AdminCollectionsForecastDto> {
    const horizon = 90;
    const to = new Date(now.getTime() + horizon * DAY);
    const pricing = await platformPricing(this.admin);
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
    for (const c of await this.upcomingCharges(now, to, pricing)) {
      const days = Math.floor((c.date.getTime() - now.getTime()) / DAY);
      const b = buckets.find((x) => days >= x.fromDays && days <= x.toDays) ?? buckets[2]!;
      b.byMethod[c.method] = round2(b.byMethod[c.method] + c.amount);
      b.total = round2(b.total + c.amount);
      b.count += 1;
    }

    const [receivables, sepaPending, cardIssues] = await Promise.all([
      this.receivables(now),
      this.admin.platformSepaRemittanceItem.findMany({
        where: { itemStatus: 'pending' },
        select: { amount: true },
      }),
      this.admin.platformRedsysCard.count({ where: { lastError: { not: null } } }),
    ]);

    return {
      pricesIncludeVat: pricing.includeVat,
      buckets,
      overdue: {
        total: receivables.total,
        count: receivables.items.filter((i) => !i.overdue?.sepaInProgress).length,
      },
      inSepaRemittance: {
        total: round2(sepaPending.reduce((sum, i) => sum + i.amount / 100, 0)),
        count: sepaPending.length,
      },
      cardIssues,
    };
  }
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
