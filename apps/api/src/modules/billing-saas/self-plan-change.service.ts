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
  resolvePlanFeatures,
  type SelfPlanChangeChargeDto,
  type SelfPlanChangePreviewDto,
  type TenantSubscriptionDto,
} from '@storageos/shared';

import { reconcileCustomDomainPause } from '../../common/custom-domain-pause';
import { formatDateLong, formatEur } from '../../common/format';
import { AuditService } from '../auth/audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { billableUnits } from './billable-units';
import { BillingSaasService } from './billing-saas.service';
import { computeSubscriptionDue, type SubscriptionDueInput } from './platform-due';
import { addonFitsPlan } from './saas-addons.service';
import {
  DUE_SUBSCRIPTION_INCLUDE,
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
 * Regla (la más sencilla y coherente con la deuda única por suscripción): el
 * cambio es inmediato —funciones y límites del plan nuevo desde ya— y el precio
 * nuevo vale desde la SIGUIENTE cuota. Lo ya pagado no se recalcula ni se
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
    // El disparador de la base de datos congela el precio del plan nuevo (decisión 6).
    await this.admin.tenantSubscription.update({
      where: { tenantId: args.tenantId },
      data: { planId: plan.id, billingCycle: preview.cycle },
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
    const currentInput = dueInputOf(row, ctx);
    const due = computeSubscriptionDue(currentInput, now, ctx.pricing);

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
      const systemName = currentInput.addons.find((a) => a.isSystem)?.name;
      nextInput.addons = [
        ...currentInput.addons.filter((a) => !a.isSystem && !goneIds.has(a.id)),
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
      featuresLost: samePlan ? [] : [...before].filter((f) => !newFeatures.has(f)).map(label),
      removedAddons,
      couponLost,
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
