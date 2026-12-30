import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  EXTRA_UNITS_ADDON_SLUG,
  FEATURE_LABELS,
  chargeCycleFor,
  expandIncludedFeatures,
  extraUnitsFor,
  isPlanDowngrade,
  resolvePlanFeatures,
  type SelfPlanChangeChargeDto,
  type SelfPlanChangePreviewDto,
  type TenantSubscriptionDto,
} from '@storageos/shared';

import { reconcileCustomDomainPause } from '../../common/custom-domain-pause';
import { formatDateLong, formatEur, todayInTimezone, zonedNextDayStart } from '../../common/format';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { billableUnits } from './billable-units';
import { BillingSaasService } from './billing-saas.service';
import { computeSubscriptionDue, type SubscriptionDueInput } from './platform-due';
import { addonFitsPlan } from './saas-addons.service';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';
import {
  assertStripeSubscriptionWritableInRecovery,
  isStripeSubscriptionFrozenInRecovery,
} from './stripe-subscription-guard';
import {
  DUE_SUBSCRIPTION_INCLUDE,
  currentDueInputOf,
  dueInputOf,
  loadDueContext,
  type DueSubscriptionRow,
} from './subscription-due.loader';

import type { PlatformPricing } from './platform-pricing';
import type { RequestMeta } from '../auth/auth.service';

type Cycle = 'monthly' | 'yearly';

const CYCLE_LABEL: Record<Cycle, string> = { monthly: 'mensual', yearly: 'anual' };

const VIA_LABEL: Record<string, string> = {
  manual: 'pago a mano',
  sepa: 'domiciliación SEPA',
  redsys: 'tarjeta guardada (Redsys)',
  stripe: 'Stripe',
};

/** Borra la bajada de plan programada (decisión M6). */
const CLEAR_SCHEDULED = {
  scheduledPlanId: null,
  scheduledBillingCycle: null,
  scheduledPlanAt: null,
  scheduledPlanCoupon: null,
  scheduledPlanRequestedAt: null,
  scheduledPlanByUserId: null,
} as const;

interface Prepared {
  preview: SelfPlanChangePreviewDto;
  row: DueSubscriptionRow;
  plan: { id: string; slug: string; name: string };
  tenantName: string;
}

/**
 * Cambio de plan (y de periodicidad) del propio tenant cuando su cuota NO se
 * cobra por Stripe: pago a mano, transferencia, domiciliación SEPA o tarjeta
 * guardada de Redsys (mejora 4 de «Catálogo y precios», 2026-12-04).
 *
 * Regla (decisión M6 del dueño): SUBIR de plan (o cambiar solo el ciclo) es
 * inmediato —funciones y límites del plan nuevo desde ya— y el precio nuevo
 * vale desde la SIGUIENTE cuota; BAJAR se programa para el final del periodo
 * pagado: hasta entonces conserva su plan y sus funciones, se ve en
 * Suscripción con su fecha y se puede anular, y la tarea diaria de los
 * cambios de precio lo aplica ese día. Lo ya pagado no se recalcula ni se
 * prorratea. Como la deuda se calcula con el precio de la suscripción, con
 * cuotas pendientes no se puede cambiar (se recalcularían al precio nuevo):
 * primero se pagan. En prueba cambia el plan de la prueba (no la acaba); en
 * solo lectura, el plan que pagará.
 *
 * Quien paga por Stripe sigue por `BillingSaasService.changePlanSelfService`
 * (Stripe prorratea).
 */
@Injectable()
export class SelfPlanChangeService {
  private readonly logger = new Logger(SelfPlanChangeService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly billing: BillingSaasService,
    private readonly audit: AuditService,
    private readonly sepaTiers: SepaMandateTiersService,
  ) {}

  /** Vista previa del cambio (también para quien paga por Stripe, sin aplicar). */
  async preview(
    tenantId: string,
    planId: string,
    wanted?: Cycle,
  ): Promise<SelfPlanChangePreviewDto> {
    return (await this.prepare(tenantId, planId, wanted)).preview;
  }

  /**
   * Cambia de plan o de periodicidad. Con Stripe, el cambio de siempre; sin
   * Stripe, el de esta clase.
   */
  async change(args: {
    tenantId: string;
    userId: string;
    planId: string;
    billingCycle?: Cycle | undefined;
    couponCode?: string | null;
    meta: RequestMeta;
  }): Promise<TenantSubscriptionDto> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: args.tenantId },
      select: { stripeSubscriptionId: true, billingMode: true },
    });
    if (sub?.stripeSubscriptionId) return this.billing.changePlanSelfService(args);
    const { preview, row, plan, tenantName } = await this.prepare(
      args.tenantId,
      args.planId,
      args.billingCycle,
    );
    if (!preview.allowed && preview.blocked) {
      const Err =
        preview.blocked.code === 'plan_change_with_debt' ? ConflictException : BadRequestException;
      throw new Err({ code: preview.blocked.code, message: preview.blocked.message });
    }
    // Un cupón escrito al cambiar de plan queda asignado (como al pagar).
    const fromPlan = row.planId;
    const fromCycle: Cycle = row.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    if (preview.timing === 'scheduled' && preview.appliesAt) {
      return this.schedule(args, { preview, row, plan, tenantName });
    }
    // El disparador de la base de datos congela el precio del plan nuevo
    // (decisión 6). Un cambio ya deja sin efecto la bajada que hubiera programada.
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: { planId: plan.id, billingCycle: preview.cycle, ...CLEAR_SCHEDULED },
    });
    let removedAddons: string[] = [];
    if (plan.id !== fromPlan) {
      removedAddons = await this.billing
        .reconcileAddonsAfterPlanChange(args.tenantId)
        .catch((err: unknown) => {
          this.logger.warn(`[cambio de plan] extras de ${args.tenantId}: ${String(err)}`);
          return [] as string[];
        });
      await reconcileCustomDomainPause(this.admin, args.tenantId).catch(() => undefined);
    }
    if (args.couponCode) {
      await this.billing
        .applyCouponToSubscription({
          tenantId: args.tenantId,
          code: args.couponCode,
          source: 'self',
        })
        .catch((err: unknown) =>
          this.logger.warn(`[cambio de plan] cupón de ${args.tenantId}: ${String(err)}`),
        );
    }
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action:
        plan.id === fromPlan ? 'saas_billing.billing_cycle_changed' : 'saas_billing.plan_changed',
      entityType: 'TenantSubscription',
      entityId: row.id,
      changes: {
        from: fromPlan,
        to: plan.id,
        toSlug: plan.slug,
        cycleFrom: fromCycle,
        cycleTo: preview.cycle,
        via: preview.via,
        self: true,
        ...(preview.inTrial ? { inTrial: true } : {}),
        ...(preview.effectiveFrom ? { priceFrom: preview.effectiveFrom } : {}),
        ...(removedAddons.length ? { removedAddons } : {}),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    // Aviso al super admin (el cobro es suyo: remesa, TPV o pago a mano).
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_billing.self_plan_changed',
          title:
            plan.id === fromPlan
              ? `${tenantName} pasa a pago ${CYCLE_LABEL[preview.cycle]}`
              : `${tenantName} cambia al plan ${plan.name}`,
          body: this.noticeBody(preview),
          link: `/admin/tenants/${args.tenantId}?tab=payments`,
        },
      })
      .catch((err: unknown) =>
        this.logger.warn(`[cambio de plan] aviso al super admin: ${String(err)}`),
      );
    // Contratar justo lo que proponía una propuesta abierta la da por aceptada (decisión 10).
    await this.billing.acceptQuoteOffers(args.tenantId);
    return this.billing.getCurrentSubscription(args.tenantId);
  }

  /**
   * Bajada de plan programada al final del periodo pagado (decisión M6): hasta
   * entonces conserva su plan y sus funciones. Se ve en Suscripción y se puede
   * anular; la aplica la tarea diaria de los cambios de precio.
   */
  private async schedule(
    args: {
      tenantId: string;
      userId: string;
      couponCode?: string | null;
      meta: RequestMeta;
    },
    { preview, row, plan, tenantName }: Prepared,
  ): Promise<TenantSubscriptionDto> {
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: {
        scheduledPlanId: plan.id,
        scheduledBillingCycle: preview.cycle,
        scheduledPlanAt: row.currentPeriodEnd,
        scheduledPlanCoupon: args.couponCode?.trim() || null,
        scheduledPlanRequestedAt: new Date(),
        scheduledPlanByUserId: args.userId,
      },
    });
    await this.audit.write({
      tenantId: args.tenantId,
      userId: args.userId,
      action: 'saas_billing.plan_change_scheduled',
      entityType: 'TenantSubscription',
      entityId: row.id,
      changes: {
        from: row.planId,
        to: plan.id,
        toSlug: plan.slug,
        cycleTo: preview.cycle,
        appliesAt: preview.appliesAt,
        via: preview.via,
        self: true,
        ...(preview.removedAddons.length ? { removedAddons: preview.removedAddons } : {}),
      },
      ipAddress: args.meta.ipAddress ?? null,
      userAgent: args.meta.userAgent ?? null,
    });
    await this.notifySuperAdmin({
      title: `${tenantName} baja al plan ${plan.name} el ${formatDateLong(row.currentPeriodEnd)}`,
      body: `${this.noticeBody(preview)} Conserva su plan hasta esa fecha; puede anularlo desde Suscripción.`,
      tenantId: args.tenantId,
    });
    return this.billing.getCurrentSubscription(args.tenantId);
  }

  /** Anula la bajada programada: se queda en el plan que tiene. */
  async cancelScheduled(args: {
    tenantId: string;
    userId: string;
    meta: RequestMeta;
  }): Promise<TenantSubscriptionDto> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      args.tenantId,
      'anular el cambio de plan de una suscripción de Stripe',
    );
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId: args.tenantId },
      select: {
        id: true,
        scheduledPlanId: true,
        scheduledPlanAt: true,
        tenant: { select: { name: true } },
      },
    });
    if (!sub?.scheduledPlanId) {
      throw new BadRequestException({
        code: 'no_scheduled_plan_change',
        message: 'No tienes ningún cambio de plan programado.',
      });
    }
    const cleared = await this.admin.tenantSubscription.updateMany({
      where: { tenantId: args.tenantId, scheduledPlanId: sub.scheduledPlanId },
      data: CLEAR_SCHEDULED,
    });
    if (cleared.count === 1) {
      await this.audit.write({
        tenantId: args.tenantId,
        userId: args.userId,
        action: 'saas_billing.plan_change_unscheduled',
        entityType: 'TenantSubscription',
        entityId: sub.id,
        changes: { planId: sub.scheduledPlanId, appliesAt: sub.scheduledPlanAt?.toISOString() },
        ipAddress: args.meta.ipAddress ?? null,
        userAgent: args.meta.userAgent ?? null,
      });
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_billing.self_plan_unscheduled',
            title: `${sub.tenant.name} anula el cambio de plan programado`,
            body: 'Se queda en el plan que tiene.',
            link: `/admin/tenants/${args.tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }
    return this.billing.getCurrentSubscription(args.tenantId);
  }

  /**
   * Aplica las bajadas programadas cuya fecha ha llegado (tarea diaria de los
   * cambios de precio, antes de los cobros de la mañana). Cada una se reserva:
   * dos réplicas no la aplican dos veces. Si ya no se puede (plan desactivado,
   * pasa de los límites, ahora paga por Stripe o está exenta), se anula y se
   * avisa al tenant y al super admin.
   */
  async applyDue(now = new Date()): Promise<{ applied: number; cancelled: number }> {
    // Las de hoy (en hora de España): el día en que acaba el periodo pagado ya
    // es del plan nuevo, como dice Suscripción.
    const endOfToday = zonedNextDayStart(
      todayInTimezone('Europe/Madrid', now).toISOString().slice(0, 10),
    );
    const rows = await this.admin.tenantSubscription.findMany({
      where: { scheduledPlanId: { not: null }, scheduledPlanAt: { lt: endOfToday } },
      select: {
        id: true,
        tenantId: true,
        planId: true,
        stripeSubscriptionId: true,
        billingCycle: true,
        scheduledPlanId: true,
        scheduledBillingCycle: true,
        scheduledPlanAt: true,
        scheduledPlanCoupon: true,
        scheduledPlanByUserId: true,
        plan: { select: { name: true } },
        tenant: {
          select: { name: true, billingExempt: true, deletedAt: true, status: true },
        },
      },
    });
    let applied = 0;
    let cancelled = 0;
    for (const r of rows) {
      try {
        const res = await this.applyOne(r);
        if (res === 'applied') applied += 1;
        else if (res === 'cancelled') cancelled += 1;
      } catch (err) {
        this.logger.error(`[cambio programado] ${r.tenantId}: ${(err as Error).message}`);
      }
    }
    return { applied, cancelled };
  }

  private async applyOne(r: {
    id: string;
    tenantId: string;
    planId: string;
    stripeSubscriptionId: string | null;
    billingCycle: string;
    scheduledPlanId: string | null;
    scheduledBillingCycle: string | null;
    scheduledPlanAt: Date | null;
    scheduledPlanCoupon: string | null;
    scheduledPlanByUserId: string | null;
    plan: { name: string };
    tenant: { name: string; billingExempt: boolean; deletedAt: Date | null; status: string };
  }): Promise<'applied' | 'cancelled' | 'skipped'> {
    if (await isStripeSubscriptionFrozenInRecovery(this.admin, r.tenantId)) return 'skipped';
    const plan = r.scheduledPlanId
      ? await this.admin.subscriptionPlan.findUnique({ where: { id: r.scheduledPlanId } })
      : null;
    const cycle: Cycle = r.scheduledBillingCycle === 'yearly' ? 'yearly' : 'monthly';
    let problem: string | null = null;
    if (!plan || !plan.isActive) problem = 'el plan elegido ya no está disponible';
    else if (r.stripeSubscriptionId) problem = 'la cuota ya se cobra por Stripe';
    else if (r.tenant.billingExempt) problem = 'la cuenta está exenta de cuota';
    else if (r.tenant.deletedAt || r.tenant.status === 'cancelled')
      problem = 'la cuenta está de baja';
    else {
      try {
        await this.billing.assertFitsPlan(r.tenantId, plan, cycle === 'yearly', false);
      } catch (err) {
        const body = (err as { getResponse?: () => unknown }).getResponse?.() as
          | { message?: string }
          | undefined;
        problem = body?.message ?? 'no cabe en el plan elegido';
      }
    }
    const where = {
      id: r.id,
      scheduledPlanId: r.scheduledPlanId,
      scheduledPlanAt: r.scheduledPlanAt,
    };
    if (problem || !plan) {
      const cleared = await this.admin.tenantSubscription.updateMany({
        where,
        data: CLEAR_SCHEDULED,
      });
      if (cleared.count !== 1) return 'skipped';
      const reason = problem ?? 'el plan elegido ya no está disponible';
      if (!r.tenant.deletedAt) {
        await this.admin.notification
          .create({
            data: {
              tenantId: r.tenantId,
              type: 'billing.plan_change_cancelled',
              title: 'No se ha podido cambiar de plan',
              body: `El cambio de plan que tenías programado no se ha aplicado: ${reason}. Sigues en el plan ${r.plan.name}.`,
              link: '/settings/saas-billing',
            },
          })
          .catch(() => undefined);
      }
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_billing.self_plan_changed',
            title: `${r.tenant.name}: el cambio de plan programado no se ha aplicado`,
            body: `Motivo: ${reason}. Sigue en el plan ${r.plan.name}.`,
            link: `/admin/tenants/${r.tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
      return 'cancelled';
    }
    // El disparador congela el precio de catálogo del plan nuevo y borra la
    // programación (cambia `plan_id`).
    const claimed = await this.admin.tenantSubscription.updateMany({
      where,
      data: { planId: plan.id, billingCycle: cycle, ...CLEAR_SCHEDULED },
    });
    if (claimed.count !== 1) return 'skipped';
    const removedAddons = await this.billing
      .reconcileAddonsAfterPlanChange(r.tenantId)
      .catch((err: unknown) => {
        this.logger.warn(`[cambio programado] extras de ${r.tenantId}: ${String(err)}`);
        return [] as string[];
      });
    await reconcileCustomDomainPause(this.admin, r.tenantId).catch(() => undefined);
    if (r.scheduledPlanCoupon) {
      await this.billing
        .applyCouponToSubscription({
          tenantId: r.tenantId,
          code: r.scheduledPlanCoupon,
          source: 'self',
        })
        .catch((err: unknown) =>
          this.logger.warn(`[cambio programado] cupón de ${r.tenantId}: ${String(err)}`),
        );
    }
    await this.audit.write({
      tenantId: r.tenantId,
      userId: r.scheduledPlanByUserId,
      action: 'saas_billing.plan_changed',
      entityType: 'TenantSubscription',
      entityId: r.id,
      changes: {
        from: r.planId,
        to: plan.id,
        toSlug: plan.slug,
        cycleTo: cycle,
        self: true,
        scheduled: true,
        ...(removedAddons.length ? { removedAddons } : {}),
      },
    });
    await this.admin.notification
      .create({
        data: {
          tenantId: r.tenantId,
          type: 'billing.plan_changed',
          title: `Tu plan es ahora ${plan.name}`,
          body: `Se ha aplicado el cambio de plan que programaste: desde hoy tienes el plan ${plan.name}${
            removedAddons.length ? ` y se han dado de baja ${removedAddons.join(', ')}` : ''
          }.`,
          link: '/settings/saas-billing',
        },
      })
      .catch(() => undefined);
    await this.notifySuperAdmin({
      title: `${r.tenant.name} pasa al plan ${plan.name} (cambio programado)`,
      body: `De ${r.plan.name} a ${plan.name} (${CYCLE_LABEL[cycle]}).`,
      tenantId: r.tenantId,
    });
    await this.billing.acceptQuoteOffers(r.tenantId).catch(() => undefined);
    return 'applied';
  }

  /** Aviso al super admin (campana y móvil, decisión M10). */
  private async notifySuperAdmin(n: { title: string; body: string; tenantId: string }) {
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_billing.self_plan_changed',
          title: n.title,
          body: n.body,
          link: `/admin/tenants/${n.tenantId}?tab=payments`,
        },
      })
      .catch((err: unknown) =>
        this.logger.warn(`[cambio de plan] aviso al super admin: ${String(err)}`),
      );
  }

  private noticeBody(p: SelfPlanChangePreviewDto): string {
    const from = `${p.current.planName} (${CYCLE_LABEL[p.current.cycle]}, ${formatEur(p.current.total)} por cuota)`;
    const to = `${p.next.planName} (${CYCLE_LABEL[p.next.cycle]}, ${formatEur(p.next.total)} por cuota)`;
    const when = p.inTrial
      ? 'Está en prueba: cambia el plan de la prueba.'
      : p.readOnly
        ? 'Aún no ha pagado: es el plan que pagará.'
        : p.effectiveFrom
          ? `El precio nuevo se cobra desde la cuota del ${formatDateLong(new Date(p.effectiveFrom))}.`
          : '';
    return `De ${from} a ${to}, por ${VIA_LABEL[p.via] ?? p.via}. ${when}`.trim();
  }

  private async prepare(tenantId: string, planId: string, wanted?: Cycle): Promise<Prepared> {
    const [row, plan] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: DUE_SUBSCRIPTION_INCLUDE,
      }),
      this.admin.subscriptionPlan.findUnique({ where: { id: planId } }),
    ]);
    if (!row) {
      throw new NotFoundException({ code: 'no_subscription', message: 'Sin suscripción' });
    }
    if (row.tenant.billingExempt) {
      throw new BadRequestException({
        code: 'billing_exempt',
        message: 'Tu cuenta está exenta de cuota. Para cambiar de plan, contacta con soporte.',
      });
    }
    const samePlan = !!plan && plan.id === row.planId;
    if (
      !plan ||
      (!plan.isActive && !samePlan) ||
      (!plan.isPublic && !samePlan && !(await this.planOffered(tenantId, plan.id)))
    ) {
      throw new BadRequestException({ code: 'plan_not_available', message: 'Plan no disponible' });
    }
    const onStripe = !!row.stripeSubscriptionId;
    const via: SelfPlanChangePreviewDto['via'] = onStripe
      ? 'stripe'
      : row.billingMode === 'sepa' || row.billingMode === 'redsys'
        ? row.billingMode
        : 'manual';
    const currentCycle: Cycle = row.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const requested: Cycle = wanted ?? currentCycle;
    const planYearly = { priceYearly: Number(plan.priceYearly), includedUnits: plan.includedUnits };
    let cycle: Cycle = chargeCycleFor(planYearly, requested);
    let cycleAdjusted = requested === 'yearly' && cycle !== 'yearly';
    const inTrial = row.tenant.status === 'trial' || row.status === 'trial';
    const readOnly = row.status === 'expired';

    const ctx = await loadDueContext(this.admin, [row]);
    const now = new Date();
    // La cuota de hoy con su plan de hoy (sin una bajada ya programada); la
    // deuda, con la definición única (que sí la tiene en cuenta).
    const currentInput = currentDueInputOf(row, ctx);
    const due = computeSubscriptionDue(dueInputOf(row, ctx), now, ctx.pricing);

    // ---- qué impide el cambio
    let blocked: SelfPlanChangePreviewDto['blocked'] = null;
    if (cycle === 'yearly' && (via === 'sepa' || via === 'redsys')) {
      // Decisión 21: la domiciliación y la tarjeta guardada cobran cada mes.
      blocked = {
        code: 'yearly_not_with_billing_mode',
        message: `Tu cuota se cobra cada mes ${
          via === 'sepa' ? 'por domiciliación bancaria' : 'con tu tarjeta guardada'
        }, que no admite cobros anuales. Para pagar el año entero hay dos formas: con tarjeta en el momento o por transferencia. Escríbenos desde Soporte con la que prefieras.`,
      };
      cycle = 'monthly';
      cycleAdjusted = true;
    } else if (samePlan && cycle === currentCycle) {
      blocked =
        cycleAdjusted && currentCycle === 'monthly'
          ? {
              code: 'yearly_not_available',
              message: 'Este plan solo se paga por meses: no tiene pago anual.',
            }
          : row.scheduledPlanId && row.scheduledPlanAt
            ? {
                code: 'plan_change_scheduled',
                message: `Ya estás en ese plan. Tienes programado el cambio de plan para el ${formatDateLong(
                  row.scheduledPlanAt,
                )}: anúlalo para quedarte en este.`,
              }
            : { code: 'already_on_plan', message: 'Ya estás en ese plan.' };
    } else if (!onStripe && due.overdue && due.overdue.amount > 0) {
      blocked = {
        code: 'plan_change_with_debt',
        message: `Tienes ${formatEur(due.overdue.amount)} pendientes de tu cuota desde el ${formatDateLong(
          due.overdue.since,
        )}. Págalo antes de cambiar de plan: la cuota pendiente se cobra con el plan que tenías.`,
      };
    }
    if (!blocked) {
      try {
        await this.billing.assertFitsPlan(tenantId, plan, cycle === 'yearly', samePlan);
      } catch (err) {
        const body = (err as { getResponse?: () => unknown }).getResponse?.() as
          | { code?: string; message?: string }
          | undefined;
        blocked = {
          code: body?.code ?? 'plan_not_available',
          message: body?.message ?? 'No puedes pasar a este plan.',
        };
      }
    }

    // ---- la cuota con el plan nuevo (el cálculo único, como la deuda)
    const nextInput: SubscriptionDueInput = {
      ...currentInput,
      billingCycle: cycle,
      plan: samePlan
        ? currentInput.plan
        : {
            name: plan.name,
            // El precio del catálogo: es el que se congela al cambiar (decisión 6).
            priceMonthly: plan.priceMonthly,
            priceYearly: plan.priceYearly,
            includedUnits: plan.includedUnits,
          },
    };
    let couponLost: string | null = null;
    if (
      !samePlan &&
      row.coupon &&
      row.coupon.planIds.length > 0 &&
      !row.coupon.planIds.includes(plan.id)
    ) {
      couponLost = row.coupon.code;
      nextInput.coupon = null;
    }
    const newFeatures = new Set(expandIncludedFeatures(resolvePlanFeatures(plan)));
    const currentPlanRow = await this.admin.subscriptionPlan.findUnique({
      where: { id: row.planId },
      select: { slug: true, tenantFeatures: true },
    });
    const before = new Set(
      expandIncludedFeatures(
        resolvePlanFeatures(currentPlanRow ?? { slug: '', tenantFeatures: [] }),
      ),
    );
    const removedAddons: string[] = [];
    if (!samePlan) {
      // Extras que se dan de baja (el plan nuevo los incluye o no los admite),
      // como `reconcileAfterPlanChange`.
      const owned = await this.admin.tenantSubscriptionAddon.findMany({
        where: { tenantId, suspendedAt: null, cancelledAt: null, addon: { isSystem: false } },
        select: { id: true, addon: { select: { name: true, feature: true, planSlugs: true } } },
      });
      const goneIds = new Set<string>();
      for (const a of owned) {
        const gone =
          (!!a.addon.feature && newFeatures.has(a.addon.feature as never)) ||
          !addonFitsPlan(a.addon, plan.slug);
        if (gone) {
          goneIds.add(a.id);
          removedAddons.push(a.addon.name);
        }
      }
      // Trasteros de más con el plan nuevo (plan por trastero).
      const units = plan.includedUnits != null ? await billableUnits(this.admin, tenantId) : 0;
      const extra = extraUnitsFor(units, plan.includedUnits);
      const systemName = currentInput.addons.find(
        (a) => a.isSystem && a.extraUnits !== false,
      )?.name;
      // Tramo de domiciliaciones SEPA con el plan nuevo (se aplica desde el cambio).
      const keepsSepaAddon = owned.some((a) => a.addon.feature === 'sepa' && !goneIds.has(a.id));
      const sepaAmount = await this.sepaTiers
        .supplementForPlan(tenantId, [...newFeatures], keepsSepaAddon)
        .catch(() => 0);
      nextInput.addons = [
        ...currentInput.addons.filter((a) => !a.isSystem && !goneIds.has(a.id)),
        ...(sepaAmount > 0
          ? [
              {
                id: 'sepa-mandates',
                name: 'Domiciliaciones adicionales',
                priceMonthly: sepaAmount,
                quantity: 1,
                billingMode: 'manual',
                nextChargeAt: null,
                suspendedAt: null,
                isSystem: true,
                extraUnits: false,
              },
            ]
          : []),
        ...(extra > 0
          ? [
              {
                id: 'extra-units',
                name: systemName ?? 'Trasteros de más',
                priceMonthly: row.extraUnitPrice ?? (await this.catalogUnitPrice()),
                quantity: extra,
                billingMode: 'manual',
                nextChargeAt: null,
                suspendedAt: null,
                isSystem: true,
              },
            ]
          : []),
      ];
    }
    const current = this.chargeOf(currentInput, row.plan.name, now, ctx.pricing);
    const next = this.chargeOf(nextInput, samePlan ? row.plan.name : plan.name, now, ctx.pricing);
    const label = (f: string) => FEATURE_LABELS[f as keyof typeof FEATURE_LABELS] ?? f;
    const featuresLost = samePlan ? [] : [...before].filter((f) => !newFeatures.has(f));
    // Decisión M6: bajar de plan se aplica al final del periodo pagado (con
    // algo de periodo por delante y pagado de verdad: no en prueba ni sin pagar).
    const scheduled =
      !samePlan &&
      !onStripe &&
      !inTrial &&
      !readOnly &&
      row.currentPeriodEnd.getTime() > now.getTime() &&
      isPlanDowngrade({
        currentMonthly: Number(row.planPriceMonthly ?? row.plan.priceMonthly),
        nextMonthly: Number(plan.priceMonthly),
        featuresLost: featuresLost.length,
      });
    const appliesAt = scheduled ? row.currentPeriodEnd.toISOString().slice(0, 10) : null;
    if (
      !blocked &&
      scheduled &&
      row.scheduledPlanId === plan.id &&
      (row.scheduledBillingCycle === 'yearly' ? 'yearly' : 'monthly') === cycle
    ) {
      blocked = {
        code: 'plan_change_already_scheduled',
        message: `Ya tienes programado este cambio para el ${formatDateLong(row.currentPeriodEnd)}.`,
      };
    }

    const preview: SelfPlanChangePreviewDto = {
      planId: plan.id,
      planName: plan.name,
      cycle,
      cycleAdjusted,
      via,
      inTrial,
      readOnly,
      allowed: blocked == null,
      blocked,
      current,
      next,
      effectiveFrom:
        onStripe || inTrial || readOnly ? null : row.currentPeriodEnd.toISOString().slice(0, 10),
      pricesIncludeVat: ctx.pricing.includeVat,
      featuresGained: samePlan ? [] : [...newFeatures].filter((f) => !before.has(f)).map(label),
      featuresLost: featuresLost.map(label),
      removedAddons,
      couponLost,
      timing: scheduled ? 'scheduled' : 'now',
      appliesAt,
    };
    return { preview, row, plan, tenantName: row.tenant.name };
  }

  /** La cuota de una entrada del cálculo, como si se cobrara (también en prueba). */
  private chargeOf(
    input: SubscriptionDueInput,
    planName: string,
    now: Date,
    pricing: PlatformPricing,
  ): SelfPlanChangeChargeDto {
    const periodEnd =
      input.currentPeriodEnd.getTime() > now.getTime() ? input.currentPeriodEnd : now;
    const forced: SubscriptionDueInput = {
      ...input,
      tenant: { ...input.tenant, status: 'active', billingExempt: false, cancelScheduledAt: null },
      status: 'active',
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      cancelRequestedAt: null,
    };
    const due = computeSubscriptionDue(forced, now, pricing);
    return {
      planName,
      cycle: due.cycle,
      lines: (due.nextCharge?.lines ?? []).map((l) => ({ label: l.label, amount: l.amount })),
      total: due.nextCharge?.total ?? 0,
    };
  }

  private async catalogUnitPrice(): Promise<number> {
    const a = await this.admin.subscriptionAddon.findUnique({
      where: { slug: EXTRA_UNITS_ADDON_SLUG },
      select: { priceMonthly: true },
    });
    return Number(a?.priceMonthly ?? 0);
  }

  /** ¿Tiene una propuesta abierta con ese plan? (puede pasar a un plan oculto). */
  private async planOffered(tenantId: string, planId: string): Promise<boolean> {
    const n = await this.admin.platformQuoteOffer.count({
      where: {
        tenantId,
        planId,
        status: { in: ['sent', 'accepting'] },
        OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
      },
    });
    return n > 0;
  }
}
