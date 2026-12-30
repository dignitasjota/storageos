import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  acceptedOfferPrice,
  addonUnitPrice,
  chargeCycleFor,
  parseAddonPriceTiers,
  quoteOfferInvalidLabel,
  resolvePlanFeatures,
  type QuoteOfferSnapshot,
  type TenantFeature,
  type TenantQuoteOfferDto,
  type TenantSubscriptionDto,
} from '@storageos/shared';

import { reconcileCustomDomainPause } from '../../../common/custom-domain-pause';
import { AuditService } from '../../auth/audit.service';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { BillingSaasService } from '../billing-saas.service';
import { PlatformCouponsService } from '../platform-coupons.service';
import { SaasAddonsService } from '../saas-addons.service';
import { assertStripeSubscriptionWritableInRecovery } from '../stripe-subscription-guard';

import { refreshOfferValidity } from './quote-offer-validity';

import type { RequestMeta } from '../../auth/auth.service';
import type { Prisma } from '@storageos/database';

/** Una aceptación que se quedó a medias (caída del proceso) se puede repetir pasado esto. */
const ACCEPTING_STALE_MS = 10 * 60_000;

const STATUS_MESSAGES: Record<string, string> = {
  accepted: 'Esta propuesta ya está aceptada.',
  rejected: 'Esta propuesta se marcó como rechazada. Pide otra si te interesa.',
  expired: 'Esta propuesta ha caducado. Pide otra si te interesa.',
  superseded: 'Esta propuesta se sustituyó por otra más reciente.',
};

/**
 * Propuestas de cuota del lado del tenant (decisión 10 del dueño): las ve en
 * Suscripción y las acepta con un botón. Al aceptarla se ASIGNAN a la
 * suscripción el plan, el ciclo, los extras y el cupón propuestos, con los
 * precios con los que se le propuso, y se cobra por donde paga: Stripe (se
 * cambia en su suscripción), domiciliación SEPA, tarjeta guardada (Redsys) o a
 * mano (la deuda única ya lo calcula con lo asignado).
 */
@Injectable()
export class QuoteOfferAcceptanceService {
  private readonly logger = new Logger(QuoteOfferAcceptanceService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly billing: BillingSaasService,
    private readonly coupons: PlatformCouponsService,
    private readonly addons: SaasAddonsService,
    private readonly audit: AuditService,
  ) {}

  /** Caducan las que pasaron su fecha (de este tenant). */
  private async expireStale(tenantId: string): Promise<void> {
    const now = new Date();
    await this.admin.platformQuoteOffer.updateMany({
      where: { tenantId, status: 'sent', expiresAt: { lt: now } },
      data: { status: 'expired', resolvedAt: now },
    });
  }

  /** Propuestas abiertas del tenant (también las que le llegaron siendo lead). */
  async listOpen(tenantId: string): Promise<TenantQuoteOfferDto[]> {
    await this.expireStale(tenantId);
    // Si ya no se pueden aceptar (plan desactivado, cupón caducado…), se ve al momento.
    await refreshOfferValidity(this.admin, { tenantId });
    const rows = await this.admin.platformQuoteOffer.findMany({
      where: { tenantId, status: 'sent' },
      orderBy: { createdAt: 'desc' },
      include: { plan: { select: { name: true } } },
      take: 10,
    });
    return rows.map((r) => {
      const snap = r.snapshot as unknown as QuoteOfferSnapshot | null;
      return {
        id: r.id,
        planId: r.planId,
        planName: r.plan.name,
        cycle: r.cycle === 'yearly' ? 'yearly' : 'monthly',
        lines: snap?.lines ?? [{ label: `Plan ${r.plan.name}`, amount: Number(r.total) }],
        couponCode: r.couponCode,
        discount: snap?.discount ?? 0,
        couponMonths: snap?.coupon?.months ?? null,
        total: Number(r.total),
        totalAfterCoupon: snap?.totalAfterCoupon ?? null,
        expiresAt: r.expiresAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        unavailable: quoteOfferInvalidLabel(r.invalidReason),
      };
    });
  }

  async accept(
    tenantId: string,
    offerId: string,
    actor: { userId: string; meta: RequestMeta },
  ): Promise<TenantSubscriptionDto> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      tenantId,
      'aceptar una propuesta con una suscripción de Stripe',
    );
    const now = new Date();
    // Reserva la propuesta (doble clic: solo una aceptación a la vez).
    const claimed = await this.admin.platformQuoteOffer.updateMany({
      where: {
        id: offerId,
        tenantId,
        OR: [
          { status: 'sent', OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] },
          { status: 'accepting', resolvedAt: { lt: new Date(now.getTime() - ACCEPTING_STALE_MS) } },
        ],
      },
      data: { status: 'accepting', resolvedAt: now },
    });
    if (claimed.count === 0) {
      await this.expireStale(tenantId);
      const row = await this.admin.platformQuoteOffer.findFirst({
        where: { id: offerId, tenantId },
        select: { status: true },
      });
      if (!row) {
        throw new NotFoundException({
          code: 'offer_not_found',
          message: 'Propuesta no encontrada',
        });
      }
      if (row.status === 'accepting') {
        throw new ConflictException({
          code: 'offer_in_progress',
          message: 'Ya se está aceptando esta propuesta.',
        });
      }
      throw new ConflictException({
        code: row.status === 'expired' ? 'offer_expired' : 'offer_not_available',
        message: STATUS_MESSAGES[row.status] ?? 'Esta propuesta ya no está disponible.',
      });
    }
    const offer = await this.admin.platformQuoteOffer.findUniqueOrThrow({ where: { id: offerId } });
    let summary: Record<string, unknown>;
    try {
      summary = await this.apply(tenantId, offer, actor);
    } catch (err) {
      await this.admin.platformQuoteOffer.updateMany({
        where: { id: offerId, status: 'accepting' },
        data: { status: 'sent', resolvedAt: null },
      });
      throw err;
    }
    const done = new Date();
    await this.admin.platformQuoteOffer.update({
      where: { id: offerId },
      data: { status: 'accepted', resolvedAt: done },
    });
    // Las demás abiertas de este tenant ya no tienen sentido.
    await this.admin.platformQuoteOffer.updateMany({
      where: { tenantId, status: 'sent', id: { not: offerId } },
      data: { status: 'superseded', resolvedAt: done },
    });
    await this.audit.write({
      tenantId,
      userId: actor.userId,
      action: 'saas_billing.quote_offer_accepted',
      entityType: 'TenantSubscription',
      entityId: tenantId,
      changes: { offerId, ...summary },
      ipAddress: actor.meta.ipAddress ?? null,
      userAgent: actor.meta.userAgent ?? null,
    });
    return this.billing.getCurrentSubscription(tenantId);
  }

  /** Aplica la propuesta a la suscripción. Lanza sin dejar nada a medias si algo no vale. */
  private async apply(
    tenantId: string,
    offer: {
      id: string;
      planId: string;
      cycle: string;
      couponCode: string | null;
      addons: Prisma.JsonValue;
      snapshot: Prisma.JsonValue;
    },
    actor: { userId: string; meta: RequestMeta },
  ): Promise<Record<string, unknown>> {
    const [sub, plan] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: {
          tenant: { select: { billingExempt: true } },
          coupon: { select: { code: true } },
        },
      }),
      this.admin.subscriptionPlan.findUnique({ where: { id: offer.planId } }),
    ]);
    if (!sub) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'No tienes suscripción.',
      });
    }
    const samePlan = sub.planId === offer.planId;
    if (!plan || (!plan.isActive && !samePlan)) {
      throw new ConflictException({
        code: 'offer_plan_unavailable',
        message: 'El plan de esta propuesta ya no está disponible. Pide otra propuesta.',
      });
    }
    const snap = offer.snapshot as unknown as QuoteOfferSnapshot | null;
    const cycle = chargeCycleFor(
      {
        priceYearly: Number(snap?.planPriceYearly ?? plan.priceYearly ?? 0),
        includedUnits: plan.includedUnits,
      },
      offer.cycle,
    );
    // La domiciliación y la tarjeta guardada cobran cada mes: un pago anual no se puede.
    if (cycle === 'yearly' && (sub.billingMode === 'sepa' || sub.billingMode === 'redsys')) {
      throw new ConflictException({
        code: 'offer_cycle_not_available',
        // Decisión 21: sigue bloqueada, con cómo se paga la anualidad.
        message: `Esta propuesta es de pago anual y tu cuota se cobra cada mes ${
          sub.billingMode === 'sepa' ? 'por domiciliación bancaria' : 'con tu tarjeta guardada'
        }, que no admite cobros anuales. Para pagar el año entero hay dos formas: con tarjeta en el momento o por transferencia. Escríbenos desde Soporte con la que prefieras y te dejamos la propuesta lista para pagarla.`,
        details: { billingMode: sub.billingMode, payOptions: ['card_once', 'bank_transfer'] },
      });
    }
    const features = resolvePlanFeatures(plan);
    const toContract = (snap?.addons ?? this.legacyAddons(offer.addons)).filter(
      (a) => !snap?.includedAddonIds.includes(a.addonId),
    );
    const addonRows = toContract.length
      ? await this.admin.subscriptionAddon.findMany({
          where: { id: { in: toContract.map((a) => a.addonId) } },
          select: { id: true, feature: true, priceMonthly: true, priceTiers: true },
        })
      : [];
    const contract = toContract.filter((a) => {
      const row = addonRows.find((r) => r.id === a.addonId);
      return row && !(row.feature && features.includes(row.feature as TenantFeature));
    });
    const couponCode = offer.couponCode;
    const assignedCode = sub.coupon?.code ?? null;
    const currentCycle = sub.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const onStripe =
      sub.billingMode === 'stripe' && !!sub.stripeSubscriptionId && !sub.tenant.billingExempt;

    // El cupón se comprueba antes de tocar nada: desactivado, caducado, agotado o
    // borrado, la propuesta ya no se puede cumplir tal cual.
    if (couponCode && couponCode !== assignedCode) {
      try {
        await this.coupons.resolveRedeemable(couponCode, { tenantId, planId: plan.id });
      } catch (err) {
        const reason =
          err instanceof HttpException
            ? ((err.getResponse() as { message?: string }).message ?? null)
            : null;
        throw new ConflictException({
          code: 'offer_coupon_unavailable',
          message: `El cupón ${couponCode} de esta propuesta ya no se puede usar${
            reason ? ` (${reason.replace(/\.$/, '').toLowerCase()})` : ''
          }. Pide otra propuesta desde Soporte.`,
        });
      }
    }

    if (onStripe) {
      // En Stripe: el cambio de plan (con prorrateo) y el cupón en su suscripción.
      if (!samePlan || currentCycle !== cycle) {
        await this.billing.changePlanSelfService({
          tenantId,
          userId: actor.userId,
          planId: plan.id,
          billingCycle: cycle,
          couponCode: !samePlan ? couponCode : null,
          meta: actor.meta,
        });
      }
      const nowAssigned = (
        await this.admin.tenantSubscription.findUnique({
          where: { tenantId },
          select: { coupon: { select: { code: true } } },
        })
      )?.coupon?.code;
      if (couponCode && nowAssigned !== couponCode) {
        await this.billing.applyCouponToSubscription({
          tenantId,
          code: couponCode,
          source: 'offer',
        });
      }
    } else {
      // Se comprueba todo antes de tocar nada.
      await this.billing.assertFitsPlan(tenantId, plan, cycle === 'yearly', samePlan);
      await this.admin.$transaction(async (tx) => {
        await tx.tenantSubscription.update({
          where: { tenantId },
          data: { planId: plan.id, billingCycle: cycle },
        });
        // Los precios con los que se le propuso, congelados para su suscripción;
        // si el catálogo ha bajado desde entonces, el de hoy (decisión M1: el
        // menor de los dos).
        if (snap && snap.planId === plan.id) {
          const catalogYearly = Number(plan.priceYearly ?? 0);
          await tx.tenantSubscription.update({
            where: { tenantId },
            data: {
              planPriceMonthly:
                acceptedOfferPrice(snap.planPriceMonthly, Number(plan.priceMonthly)) ?? 0,
              planPriceYearly:
                acceptedOfferPrice(
                  snap.planPriceYearly && snap.planPriceYearly > 0 ? snap.planPriceYearly : null,
                  catalogYearly > 0 ? catalogYearly : null,
                ) ?? 0,
            },
          });
        }
        if (couponCode) {
          await this.coupons.assignToTenant(tenantId, couponCode, {
            tx,
            source: 'offer',
            planId: plan.id,
          });
        }
      });
      if (!samePlan) {
        await this.billing.reconcileAddonsAfterPlanChange(tenantId);
        await reconcileCustomDomainPause(this.admin, tenantId);
      }
    }

    // Extras propuestos, con el precio propuesto.
    const owned = await this.admin.tenantSubscriptionAddon.findMany({
      where: { tenantId },
      select: { addonId: true, quantity: true, suspendedAt: true },
    });
    const contracted: string[] = [];
    for (const a of contract) {
      const mine = owned.find((o) => o.addonId === a.addonId);
      if (mine && !mine.suspendedAt && mine.quantity === a.quantity) continue;
      // El precio de la foto, salvo que hoy el catálogo sea más barato (M1).
      const row = addonRows.find((r) => r.id === a.addonId);
      const catalogUnit = row
        ? addonUnitPrice(Number(row.priceMonthly), parseAddonPriceTiers(row.priceTiers), a.quantity)
        : null;
      const unitPrice = a.unitPrice != null ? acceptedOfferPrice(a.unitPrice, catalogUnit) : null;
      await this.addons.assign(tenantId, {
        addonId: a.addonId,
        quantity: a.quantity,
        ...(unitPrice != null ? { priceMonthly: unitPrice } : {}),
      });
      contracted.push(a.addonId);
    }
    if (contracted.length > 0) {
      this.logger.log(`[propuestas] ${tenantId}: extras contratados al aceptar ${offer.id}`);
    }
    return {
      planId: plan.id,
      cycle,
      couponCode,
      addons: contracted,
      via: onStripe ? 'stripe' : sub.billingMode,
    };
  }

  /** Extras de una propuesta antigua (sin foto): su precio, el del catálogo. */
  private legacyAddons(
    raw: Prisma.JsonValue,
  ): { addonId: string; quantity: number; unitPrice?: number }[] {
    return Array.isArray(raw)
      ? (raw as { addonId: string; quantity: number }[]).map((a) => ({
          addonId: a.addonId,
          quantity: a.quantity,
        }))
      : [];
  }
}
