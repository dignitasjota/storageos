import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  addonUnitPrice,
  DEFAULT_SAAS_ADDONS,
  INCLUDED_FEATURES,
  parseAddonPriceTiers,
  resolvePlanFeatures,
  type TenantFeature,
  addonPaymentDescription,
  EXTRA_UNITS_ADDON_SLUG,
  extraUnitsFor,
  SELF_ADDON_TRIAL_DAYS,
  TenantFeatures,
} from '@storageos/shared';
import StripeSDK from 'stripe';

import { reconcileCustomDomainPause } from '../../common/custom-domain-pause';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { isPayingSubscription, listPriceWithoutVat } from '../../common/saas-metrics';
import { tenantHasFeature } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { StripeGateway } from '../payments/stripe.gateway';
import { PlanLimitsService } from '../plan-limits/plan-limits.service';

import { billableUnits } from './billable-units';
import { CatalogPriceHistoryService } from './catalog-price-history.service';
import { addMonthsUtc, periodsOwed } from './platform-due';
import { promisePausesOn } from './platform-dunning-schedule';
import { amountToCharge, platformPricing } from './platform-pricing';
import { subscriptionCouponMonthly } from './subscription-coupon-summary';
import { computeDues, DUE_SUBSCRIPTION_INCLUDE } from './subscription-due.loader';

import type { AddonDue } from './platform-due';
import type {
  AddonBillingMode,
  AdminAddonAnalyticsDto,
  AssignAddonInput,
  SaasAddonDto,
  TenantAddonDto,
  TenantBillingStatusDto,
  TenantBillingSummaryDto,
  TenantLimitsDto,
  TenantSelfAddonsDto,
  UpdateTenantAddonInput,
  UpsertSaasAddonInput,
} from '@storageos/shared';

type StripeClient = InstanceType<typeof StripeSDK>;

/** Extras de serie: los crea el bootstrap por su identificador. */
const SEEDED_ADDON_SLUGS = new Set(DEFAULT_SAAS_ADDONS.map((a) => a.slug));

/** Un extra contratado hace menos de esto se puede cancelar sin deber el mes. */
const CANCEL_GRACE_MS = 24 * 60 * 60 * 1000;

const num = (d: Prisma.Decimal | number): number => Number(d);
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Motor de add-ons facturables del SaaS. `subscription_addons` es el catálogo
 * GLOBAL (como subscription_plans); `tenant_subscription_addons` son los
 * contratados por cada tenant. v1 desacoplado de Stripe: el importe efectivo
 * (plan + add-ons) alimenta las métricas y el importe sugerido del pago manual.
 * Asignar un add-on con `feature` activa el override de esa feature del tenant.
 */
/** Tramos de precio para guardar (null = precio único). */
function tiersValue(
  tiers: { minQuantity: number; unitPrice: number }[] | null | undefined,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return tiers && tiers.length > 0
    ? (parseAddonPriceTiers(tiers) as unknown as Prisma.InputJsonValue)
    : Prisma.DbNull;
}

/** Si el extra se puede tener en ese plan (vacío = en cualquiera). */
export function addonFitsPlan(addon: { planSlugs: string[] }, planSlug: string | null): boolean {
  return addon.planSlugs.length === 0 || (!!planSlug && addon.planSlugs.includes(planSlug));
}

/** Plan y cantidad permitidos para contratar un extra. */
function assertAddonAllowed(
  addon: { planSlugs: string[]; maxQuantity: number | null },
  planSlug: string | null,
  quantity: number,
): void {
  if (!addonFitsPlan(addon, planSlug)) {
    throw new BadRequestException({
      code: 'addon_not_for_plan',
      message: 'Este extra no está disponible en tu plan.',
    });
  }
  if (addon.maxQuantity != null && quantity > addon.maxQuantity) {
    throw new BadRequestException({
      code: 'addon_max_quantity',
      message: `Como mucho ${addon.maxQuantity} de este extra.`,
      details: { maxQuantity: addon.maxQuantity },
    });
  }
}

interface PlanContext {
  planFeatures: TenantFeature[];
  billingExempt: boolean;
  planSlug: string | null;
  /** Límites del plan (null = ilimitado); null si no hay suscripción. */
  planLimits: { units: number | null; facilities: number | null; users: number | null } | null;
  tenantStatus: string | null;
  subscriptionStatus: string | null;
  billingMode: string | null;
}

/** Extra solo de capacidad cuyo plan ya da ilimitado todo lo que aporta. */
function capacityUnneeded(
  addon: {
    feature: string | null;
    grantsUnits: number | null;
    grantsFacilities: number | null;
    grantsUsers: number | null;
    grantsAiQueries: number | null;
  },
  ctx: Pick<PlanContext, 'planLimits'>,
): boolean {
  if (addon.feature || (addon.grantsAiQueries ?? 0) > 0 || !ctx.planLimits) return false;
  const grants = [
    [addon.grantsUnits, ctx.planLimits.units],
    [addon.grantsFacilities, ctx.planLimits.facilities],
    [addon.grantsUsers, ctx.planLimits.users],
  ] as const;
  const given = grants.filter(([g]) => (g ?? 0) > 0);
  return given.length > 0 && given.every(([, limit]) => limit === null);
}

/** «12,50 €». */
function eurText(n: number): string {
  return `${n.toFixed(2).replace('.', ',')} €`;
}

/**
 * Por qué un tenant no puede contratar extras desde su panel (null = puede):
 * cuenta suspendida, de baja o en solo lectura (prueba terminada sin pagar).
 */
function contractBlock(ctx: PlanContext): { code: string; message: string } | null {
  if (ctx.tenantStatus === 'suspended') {
    return {
      code: 'tenant_suspended_read_only',
      message:
        'Tu cuenta está suspendida por un pago pendiente: regulariza el pago antes de contratar extras.',
    };
  }
  if (ctx.tenantStatus === 'cancelled') {
    return { code: 'tenant_cancelled', message: 'Tu cuenta está dada de baja.' };
  }
  if (ctx.subscriptionStatus === 'expired' && !ctx.billingExempt) {
    return {
      code: 'subscription_expired_read_only',
      message: 'Tu prueba ha terminado: paga tu plan para volver a contratar extras.',
    };
  }
  return null;
}

/**
 * Próximo cobro al reactivar un extra suspendido. Lo que debía al suspenderlo
 * se conserva (decisión 9) y los meses suspendido no se cobran:
 * - debía k meses, que cubrían hasta `next + k meses`: sigue debiendo esos k y
 *   lo que quedaba de esa cobertura (r) cuenta desde hoy, así que su siguiente
 *   mes empieza en hoy + r (suspenderlo y reactivarlo el mismo mes no cobra
 *   ese mes dos veces);
 * - pagado hasta después de la suspensión (k = 0): se le respetan esos días;
 * - sin fecha → hoy (o sin fecha si aún no paga el plan).
 */
export function reactivationNextCharge(
  row: { nextChargeAt: Date | null; suspendedAt: Date | null },
  now: Date,
  paysPlan: boolean,
): Date | null {
  const next = row.nextChargeAt;
  const suspendedAt = row.suspendedAt;
  if (!next || !suspendedAt) return paysPlan ? now : null;
  const owed =
    next.getTime() <= suspendedAt.getTime() ? periodsOwed(next, suspendedAt, 1, false) : 0;
  const coveredUntil = addMonthsUtc(next, owed);
  const left = Math.max(0, coveredUntil.getTime() - suspendedAt.getTime());
  return addMonthsUtc(new Date(now.getTime() + left), -owed);
}

/** «5 de enero de 2027» (hora de Madrid). */
function spanishDate(d: Date): string {
  return d.toLocaleDateString('es-ES', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Madrid',
  });
}

@Injectable()
export class SaasAddonsService {
  private readonly logger = new Logger(SaasAddonsService.name);
  private readonly stripe: StripeClient;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly limits: PlanLimitsService,
    private readonly stripeGateway: StripeGateway,
    private readonly priceHistory: CatalogPriceHistoryService,
  ) {
    this.stripe = stripeGateway.getClient();
  }

  /** Corta con 503 si Stripe no está configurado (clave placeholder de dev/test). */
  private assertStripeConfigured(): void {
    if (!this.stripeGateway.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'payments_not_configured',
        message: 'El cobro por Stripe no está configurado todavía.',
      });
    }
  }

  /** Estado de cuenta del tenant: pagos pendientes (plan past_due + add-ons suspendidos). */
  async billingStatus(tenantId: string): Promise<TenantBillingStatusDto> {
    const [subscription, suspended, promise] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { status: true, stripeSubscriptionId: true, billingMode: true },
      }),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { tenantId, suspendedAt: { not: null } },
        select: { addon: { select: { name: true, feature: true } } },
      }),
      this.admin.platformPaymentPromise.findFirst({
        where: { tenantId, endedAt: null },
        select: { until: true },
      }),
    ]);
    const tenantRow = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { billingExempt: true, status: true },
    });
    const exempt = tenantRow?.billingExempt;
    // Cuenta suspendida (impago o a mano): el panel queda en solo lectura y sus
    // inquilinos no pueden entrar al área de clientes hasta que pague.
    const suspendedAccount = tenantRow?.status === 'suspended';
    // Una cuenta exenta no paga: nunca está «pendiente de pago».
    const pastDue = !exempt && subscription?.status === 'past_due';
    // Plan impagado sin Stripe = pago manual: no hay portal de pago online, el
    // tenant regulariza avisando a soporte («He realizado el pago»).
    const planManual = pastDue && !subscription?.stripeSubscriptionId;
    // Prueba o plan gratuito terminados sin pagar: solo lectura hasta que pague.
    // Dada de baja (sin anonimizar): solo lectura, sin poder pagar.
    const cancelledAccount = tenantRow?.status === 'cancelled';
    const expired =
      !exempt && !suspendedAccount && !cancelledAccount && subscription?.status === 'expired';
    // Solo lectura que ya ha firmado la domiciliación: ya ha elegido cómo pagar.
    let sepaAwaitingFirstDebit: TenantBillingStatusDto['sepaAwaitingFirstDebit'] = null;
    if (expired && subscription?.billingMode === 'sepa') {
      const [mandate, item] = await Promise.all([
        this.admin.platformSepaMandate.findFirst({
          where: { tenantId, status: 'active', signatureStatus: { in: ['signed', 'external'] } },
          select: { id: true },
        }),
        this.admin.platformSepaRemittanceItem.findFirst({
          where: { tenantId, itemStatus: 'pending', remittance: { status: 'generated' } },
          select: { remittance: { select: { collectionDate: true } } },
        }),
      ]);
      if (mandate) {
        sepaAwaitingFirstDebit = {
          nextDebitDate: item ? item.remittance.collectionDate.toISOString().slice(0, 10) : null,
        };
      }
    }
    const suspendedAddons = suspended.map((s) => ({
      name: s.addon.name,
      feature: s.addon.feature,
    }));
    const suspendedFeatures = suspendedAddons
      .map((a) => a.feature)
      .filter((f): f is string => f !== null);
    // Lo que sus inquilinos deben y no se les está cobrando hasta que pague.
    let heldAmount = 0;
    if (suspendedAccount) {
      const agg = await this.admin.invoice.aggregate({
        where: {
          tenantId,
          kind: RECEIVABLE_KIND,
          deletedAt: null,
          status: { in: ['issued', 'overdue'] },
          total: { gt: 0 },
        },
        _sum: { total: true, amountPaid: true, amountRefunded: true },
      });
      const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
      heldAmount =
        Math.max(
          0,
          cents(agg._sum.total) - cents(agg._sum.amountPaid) - cents(agg._sum.amountRefunded),
        ) / 100;
    }
    return {
      pastDue,
      planManual,
      suspendedAddons,
      suspendedFeatures,
      suspended: suspendedAccount,
      heldAmount,
      expired,
      sepaAwaitingFirstDebit,
      cancelled: cancelledAccount,
      hasIssue:
        pastDue || suspendedAccount || expired || cancelledAccount || suspendedAddons.length > 0,
      // Con una promesa vigente el banner sigue, diciendo hasta qué día tiene plazo.
      promiseUntil:
        promise && promisePausesOn(promise.until, new Date())
          ? promise.until.toISOString().slice(0, 10)
          : null,
    };
  }

  /** Límites del plan (+ add-ons de capacidad) y uso actual del tenant. */
  async tenantLimits(tenantId: string): Promise<TenantLimitsDto> {
    // Como cuenta el límite real: sin los trasteros de locales borrados y con
    // las invitaciones pendientes (ocupan plaza de usuario).
    const [units, facilities, users, invites] = await Promise.all([
      billableUnits(this.admin, tenantId),
      this.admin.facility.count({ where: { tenantId, deletedAt: null } }),
      this.admin.user.count({ where: { tenantId, isActive: true } }),
      this.admin.invitation.count({
        where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      }),
    ]);
    return this.limits.getUsage(tenantId, { units, facilities, users: users + invites });
  }

  // ---- catálogo ----

  async listCatalog(): Promise<SaasAddonDto[]> {
    const [rows, counts] = await Promise.all([
      this.admin.subscriptionAddon.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }] }),
      // Quién lo tiene de verdad: activo (sin suspender ni cancelado) y en una
      // cuenta viva que paga o puede pagar (sin exentas ni borradas). Es la
      // cifra que avisa al desactivarlo o al cambiarle el precio.
      this.admin.tenantSubscriptionAddon.groupBy({
        by: ['addonId'],
        where: { suspendedAt: null, tenant: { deletedAt: null, billingExempt: false } },
        _count: { _all: true },
      }),
    ]);
    const by = new Map(counts.map((c) => [c.addonId, c._count._all]));
    return rows.map((r) => ({ ...this.toCatalogDto(r), tenantCount: by.get(r.id) ?? 0 }));
  }

  /**
   * Analítica global del catálogo (cross-tenant): por cada add-on, cuántos
   * tenants lo tienen activo/suspendido y su MRR. Para decisiones de producto
   * (adopción, candidatos a discontinuar).
   */
  async catalogAnalytics(): Promise<AdminAddonAnalyticsDto[]> {
    const [catalog, assignments, pricing] = await Promise.all([
      this.admin.subscriptionAddon.findMany({ orderBy: [{ isActive: 'desc' }, { name: 'asc' }] }),
      // Solo tenants vivos y no exentos (una cuenta borrada o exenta no cuenta).
      this.admin.tenantSubscriptionAddon.findMany({
        where: { tenant: { deletedAt: null, billingExempt: false } },
        select: {
          addonId: true,
          priceMonthly: true,
          quantity: true,
          suspendedAt: true,
          tenant: {
            select: {
              status: true,
              billingExempt: true,
              deletedAt: true,
              subscription: { select: { status: true } },
            },
          },
        },
      }),
      platformPricing(this.admin),
    ]);
    const stats = new Map<string, { active: number; suspended: number; revenue: number }>();
    for (const a of assignments) {
      const e = stats.get(a.addonId) ?? { active: 0, suspended: 0, revenue: 0 };
      if (a.suspendedAt) {
        e.suspended += 1;
      } else if (isPayingSubscription(a.tenant.subscription, a.tenant)) {
        // La misma definición que Métricas (`common/saas-metrics.ts`): suscripción
        // activa o con el pago atrasado de un tenant activo, y sin IVA. Las
        // pruebas, el solo lectura y las cuentas suspendidas o de baja no cuentan.
        e.active += 1;
        e.revenue += listPriceWithoutVat(num(a.priceMonthly) * a.quantity, pricing);
      }
      stats.set(a.addonId, e);
    }
    return catalog.map((c) => {
      const e = stats.get(c.id) ?? { active: 0, suspended: 0, revenue: 0 };
      return {
        addonId: c.id,
        name: c.name,
        slug: c.slug,
        feature: c.feature,
        priceMonthly: num(c.priceMonthly),
        isActive: c.isActive,
        tenantsActive: e.active,
        tenantsSuspended: e.suspended,
        monthlyRevenue: round2(e.revenue),
      };
    });
  }

  async createAddon(
    input: UpsertSaasAddonInput,
    superAdminId: string | null = null,
  ): Promise<SaasAddonDto> {
    this.validateFeature(input.feature);
    const exists = await this.admin.subscriptionAddon.findUnique({ where: { slug: input.slug } });
    if (exists) {
      throw new BadRequestException({ code: 'slug_taken', message: 'Ese slug ya existe' });
    }
    const created = await this.admin.subscriptionAddon.create({
      data: {
        slug: input.slug,
        name: input.name,
        description: input.description || null,
        priceMonthly: input.priceMonthly,
        feature: input.feature || null,
        grantsUnits: input.grantsUnits ?? null,
        grantsFacilities: input.grantsFacilities ?? null,
        grantsUsers: input.grantsUsers ?? null,
        grantsAiQueries: input.grantsAiQueries ?? null,
        priceTiers: tiersValue(input.priceTiers),
        planSlugs: input.planSlugs ?? [],
        maxQuantity: input.maxQuantity ?? null,
        isActive: input.isActive,
      },
    });
    await this.priceHistory.record({
      kind: 'addon',
      itemId: created.id,
      itemName: created.name,
      oldMonthly: null,
      newMonthly: num(created.priceMonthly),
      superAdminId,
    });
    return this.toCatalogDto(created);
  }

  async updateAddon(
    id: string,
    input: UpsertSaasAddonInput,
    superAdminId: string | null = null,
  ): Promise<SaasAddonDto> {
    this.validateFeature(input.feature);
    const current = await this.findAddon(id);
    if (current.isSystem) {
      // Los trasteros de más se buscan por su slug y se cobran con la cuota: de
      // este extra solo se cambian el nombre, la descripción y el precio.
      input = {
        ...input,
        slug: current.slug,
        feature: '',
        grantsUnits: null,
        grantsFacilities: null,
        grantsUsers: null,
        grantsAiQueries: null,
        planSlugs: current.planSlugs,
        maxQuantity: null,
        isActive: true,
      };
    }
    // Los extras de serie se buscan por su identificador al desplegar (el
    // bootstrap los crea si no existen): cambiarlo duplicaría el extra.
    if (input.slug !== current.slug && SEEDED_ADDON_SLUGS.has(current.slug)) {
      throw new BadRequestException({
        code: 'addon_slug_locked',
        message: 'Es un extra de serie: su identificador no se puede cambiar.',
      });
    }
    // Cambiar la `feature` de un add-on YA asignado dejaría overrides
    // desincronizados (los tenants perderían/ganarían features sin motivo).
    // Lo mismo la capacidad o las consultas de IA que aporta: los límites de
    // quien lo tiene cambiarían al instante con su precio congelado.
    const newFeature = input.feature || null;
    const grantsChanged =
      (input.grantsUnits ?? null) !== current.grantsUnits ||
      (input.grantsFacilities ?? null) !== current.grantsFacilities ||
      (input.grantsUsers ?? null) !== current.grantsUsers ||
      (input.grantsAiQueries ?? null) !== current.grantsAiQueries;
    if (newFeature !== current.feature || grantsChanged) {
      const assignments = await this.admin.tenantSubscriptionAddon.count({
        where: { addonId: id },
      });
      if (assignments > 0) {
        throw new BadRequestException(
          newFeature !== current.feature
            ? {
                code: 'addon_feature_locked',
                message:
                  'No se puede cambiar la función de un extra que ya tienen clientes. Crea uno nuevo.',
              }
            : {
                code: 'addon_grants_locked',
                message:
                  'No se puede cambiar lo que aporta un extra que ya tienen clientes (sus límites cambiarían con su precio de siempre). Crea uno nuevo.',
              },
        );
      }
    }
    const clash = await this.admin.subscriptionAddon.findFirst({
      where: { slug: input.slug, id: { not: id } },
      select: { id: true },
    });
    if (clash) throw new BadRequestException({ code: 'slug_taken', message: 'Ese slug ya existe' });
    const updated = await this.admin.subscriptionAddon.update({
      where: { id },
      data: {
        slug: input.slug,
        name: input.name,
        description: input.description || null,
        priceMonthly: input.priceMonthly,
        feature: input.feature || null,
        grantsUnits: input.grantsUnits ?? null,
        grantsFacilities: input.grantsFacilities ?? null,
        grantsUsers: input.grantsUsers ?? null,
        grantsAiQueries: input.grantsAiQueries ?? null,
        ...(input.priceTiers !== undefined ? { priceTiers: tiersValue(input.priceTiers) } : {}),
        ...(input.planSlugs !== undefined ? { planSlugs: input.planSlugs } : {}),
        ...(input.maxQuantity !== undefined ? { maxQuantity: input.maxQuantity } : {}),
        isActive: input.isActive,
      },
    });
    await this.priceHistory.record({
      kind: 'addon',
      itemId: id,
      itemName: updated.name,
      oldMonthly: num(current.priceMonthly),
      newMonthly: num(updated.priceMonthly),
      superAdminId,
    });
    // Si cambió el precio y ya está mapeado a Stripe, crea un Price nuevo (Prices
    // inmutables) para futuras activaciones en modo Stripe. Best-effort.
    if (updated.stripePriceId && num(current.priceMonthly) !== input.priceMonthly) {
      await this.syncStripePriceForAddon(id);
    }
    return this.toCatalogDto(updated);
  }

  // ---- por tenant ----

  async billingSummary(tenantId: string): Promise<TenantBillingSummaryDto> {
    const [subscription, addons] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: { plan: { select: { name: true, slug: true, priceMonthly: true } } },
      }),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { tenantId },
        include: {
          addon: { select: { name: true, slug: true, feature: true, isSystem: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    // El precio congelado de su suscripción (decisión 6), no el del catálogo.
    const planMonthly = subscription
      ? num(subscription.planPriceMonthly ?? subscription.plan.priceMonthly)
      : 0;
    const owed = await this.addonDues(tenantId);
    const addonDtos = addons.map((a) => {
      const due = owed.get(a.id)?.overdue;
      return {
        ...this.toTenantAddonDto(a),
        pendingAmount: due?.amount ?? 0,
        pendingPeriods: due?.periods ?? 0,
      };
    });
    // Los suspendidos se muestran (para reactivarlos) pero NO suman al total.
    const addonsMonthly = round2(
      addonDtos.filter((a) => !a.suspended).reduce((s, a) => s + a.lineTotal, 0),
    );
    const effectiveMonthly = round2(planMonthly + addonsMonthly);
    const pricing = await platformPricing(this.admin);
    // El cupón asignado resta la cuota del plan (y sus trasteros de más), nunca los extras.
    const system = addonDtos.find((a) => a.isSystem && !a.suspended);
    const coupon = subscription
      ? await subscriptionCouponMonthly(this.admin, tenantId, pricing, {
          planName: subscription.plan.name,
          planMonthly,
          extraUnits: system?.quantity ?? 0,
          // Trasteros de más al precio congelado en la suscripción (decisión 14).
          extraUnitPrice: system
            ? num(subscription.extraUnitPrice ?? system.lineTotal / Math.max(1, system.quantity))
            : 0,
        }).catch(() => null)
      : null;
    const totalMonthly = round2(effectiveMonthly - (coupon?.discountMonthly ?? 0));
    return {
      coupon,
      totalMonthly,
      totalMonthlyToCharge: amountToCharge(totalMonthly, pricing),
      planName: subscription?.plan.name ?? null,
      planSlug: subscription?.plan.slug ?? null,
      includedFeatures: [...(await this.coveredFeatures(tenantId))],
      planMonthly,
      addons: addonDtos,
      addonsMonthly,
      effectiveMonthly,
      pricesIncludeVat: pricing.includeVat,
      effectiveMonthlyToCharge: amountToCharge(effectiveMonthly, pricing),
    };
  }

  /** MRR mensual de los add-ons de un tenant (para métricas). */
  async addonsMonthly(tenantId: string): Promise<number> {
    const addons = await this.admin.tenantSubscriptionAddon.findMany({
      where: { tenantId, suspendedAt: null },
      select: { priceMonthly: true, quantity: true },
    });
    return round2(addons.reduce((s, a) => s + num(a.priceMonthly) * a.quantity, 0));
  }

  /**
   * Deuda de los extras de un tenant con la definición única
   * (`computeSubscriptionDue`): meses vencidos sin cobrar de cada uno, también
   * la congelada de un extra suspendido o cancelado (decisión 9).
   */
  private async addonDues(tenantId: string, now = new Date()): Promise<Map<string, AddonDue>> {
    const sub = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (!sub) return new Map();
    const { dues } = await computeDues(this.admin, [sub], now);
    return new Map((dues.get(tenantId)?.addons ?? []).map((a) => [a.id, a]));
  }

  // ---- trasteros de más (plan Basic) ----

  /**
   * Pone al día los trasteros de más de un plan por trastero (Basic): los que
   * pasan de los incluidos, contados ahora. No se cobran nunca aparte: van en
   * el mismo cargo que la cuota, por la vía que sea. Por eso se llama justo
   * antes de cada cobro (remesa SEPA, Redsys, Checkout) y cada día, que es lo
   * que deja en Stripe la cantidad de la próxima factura. Sin prorrateos.
   * Devuelve si ha cambiado algo.
   */
  async syncExtraUnits(tenantId: string): Promise<boolean> {
    const [sub, addon] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: {
          billingMode: true,
          stripeSubscriptionId: true,
          extraUnitPrice: true,
          plan: { select: { includedUnits: true } },
          tenant: { select: { billingExempt: true, deletedAt: true } },
        },
      }),
      this.admin.subscriptionAddon.findUnique({ where: { slug: EXTRA_UNITS_ADDON_SLUG } }),
    ]);
    if (!sub || !addon) return false;
    // Decisión 14: el precio por trastero va congelado en la suscripción (no en
    // la fila, que se borra al quedarse sin trasteros de más). La fila, la línea
    // de Stripe y la cuota toman siempre este precio.
    const unitPrice = sub.extraUnitPrice ?? addon.priceMonthly;
    const row = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { tenantId_addonId: { tenantId, addonId: addon.id } },
    });
    const included = sub.plan.includedUnits;
    const extra =
      included == null || sub.tenant.billingExempt || sub.tenant.deletedAt
        ? 0
        : extraUnitsFor(await billableUnits(this.admin, tenantId), included);
    if (extra === 0) {
      if (!row) return false;
      if (row.billingMode === 'stripe' && row.stripeSubscriptionItemId) {
        // Sin abonar lo ya cobrado: la cantidad deja de contar desde la próxima factura.
        await this.deleteStripeItem(row.stripeSubscriptionItemId, false);
      }
      await this.admin.tenantSubscriptionAddon.delete({ where: { id: row.id } });
      return true;
    }
    const current =
      row ??
      (await this.admin.tenantSubscriptionAddon.create({
        data: {
          tenantId,
          addonId: addon.id,
          priceMonthly: unitPrice,
          quantity: extra,
          // Nunca un cobro aparte (no sale en «Hoy»): va con la cuota.
          nextChargeAt: null,
        },
      }));
    const samePrice = num(current.priceMonthly) === num(unitPrice);
    if (!samePrice) {
      await this.admin.tenantSubscriptionAddon.update({
        where: { id: current.id },
        data: { priceMonthly: unitPrice },
      });
    }
    const onStripe = sub.billingMode === 'stripe' && !!sub.stripeSubscriptionId;
    if (onStripe) {
      const linked = current.billingMode === 'stripe' && !!current.stripeSubscriptionItemId;
      if (linked && samePrice && current.quantity === extra && !row?.suspendedAt) return !row;
      // Si Stripe falla no se marca nada: mañana se vuelve a intentar.
      await this.attachExtraUnitsItem(current.id, sub.stripeSubscriptionId!, addon, extra).catch(
        (err: unknown) =>
          this.logger.warn(`[basic] trasteros de más en Stripe (${tenantId}): ${String(err)}`),
      );
      return true;
    }
    if (
      row &&
      samePrice &&
      row.quantity === extra &&
      row.billingMode !== 'stripe' &&
      !row.suspendedAt &&
      !row.nextChargeAt
    ) {
      return false;
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: current.id },
      data: {
        quantity: extra,
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
        nextChargeAt: null,
        suspendedAt: null,
      },
    });
    return true;
  }

  /**
   * Enlaza los trasteros de más con su elemento de la suscripción de Stripe: si
   * ya existe (el del Checkout) lo reutiliza; si no, lo crea. Sin prorrateo: la
   * cantidad vale desde la próxima factura. La fila solo cambia si Stripe acepta.
   */
  private async attachExtraUnitsItem(
    tenantAddonId: string,
    stripeSubscriptionId: string,
    addon: Parameters<SaasAddonsService['ensureStripePrice']>[0],
    quantity: number,
  ): Promise<void> {
    const row = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { id: tenantAddonId },
      select: { stripeSubscriptionItemId: true, priceMonthly: true },
    });
    const priceId = await this.ensureStripePrice(addon);
    const items = await this.stripe.subscriptionItems.list({
      subscription: stripeSubscriptionId,
      limit: 100,
    });
    // La línea ya enlazada, aunque lleve un Price anterior: buscarla por el
    // Price de hoy creaba otra tras un cambio de precio y se cobraban las dos.
    // Sin enlace, la que lleva esta fila en los metadatos o la del Checkout.
    const linkedId = row?.stripeSubscriptionItemId ?? null;
    const existing =
      (linkedId ? items.data.find((i) => i.id === linkedId) : undefined) ??
      items.data.find((i) => i.metadata?.tenantAddonId === tenantAddonId) ??
      items.data.find((i) => i.price.id === priceId);
    // Decisión 14: Stripe cobra el precio congelado en la suscripción (que la
    // fila ya lleva). Si la línea (nueva o la que ya existe) no lo tiene, se le
    // pone con su propio importe sobre el mismo producto de Stripe.
    const frozenCents = row ? Math.round(num(row.priceMonthly) * 100) : null;
    const catalogCents = Math.round(num(addon.priceMonthly) * 100);
    const lineCents = existing ? existing.price.unit_amount : catalogCents;
    const needsOwnPrice = frozenCents != null && frozenCents !== lineCents;
    const productId = needsOwnPrice
      ? ((typeof existing?.price.product === 'string' ? existing.price.product : null) ??
        (
          await this.admin.subscriptionAddon.findUnique({
            where: { id: addon.id },
            select: { stripeProductId: true },
          })
        )?.stripeProductId ??
        null)
      : null;
    const ownPrice =
      needsOwnPrice && productId && frozenCents != null
        ? {
            price_data: {
              currency: 'eur',
              product: productId,
              unit_amount: frozenCents,
              recurring: { interval: 'month' as const },
            },
          }
        : null;
    const item = existing
      ? await this.stripe.subscriptionItems.update(existing.id, {
          ...(ownPrice ?? {}),
          quantity,
          proration_behavior: 'none',
          metadata: { kind: 'addon', tenantAddonId, addonId: addon.id },
        })
      : await this.stripe.subscriptionItems.create({
          subscription: stripeSubscriptionId,
          ...(ownPrice ?? { price: priceId }),
          quantity,
          proration_behavior: 'none',
          metadata: { kind: 'addon', tenantAddonId, addonId: addon.id },
        });
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: tenantAddonId },
      data: {
        billingMode: 'stripe',
        stripeSubscriptionItemId: item.id,
        quantity,
        nextChargeAt: null,
        suspendedAt: null,
      },
    });
  }

  /** Línea de los trasteros de más para el Checkout de Stripe (vacía si no hay). */
  async extraUnitsCheckoutLine(
    tenantId: string,
    includedUnits: number | null,
    /** Precio por trastero congelado en la suscripción (decisión 14), si se conserva. */
    frozenUnitPrice: number | null = null,
  ): Promise<
    (
      | { price: string; quantity: number }
      | {
          price_data: {
            currency: string;
            product: string;
            unit_amount: number;
            recurring: { interval: 'month' };
          };
          quantity: number;
        }
    )[]
  > {
    if (includedUnits == null) return [];
    const extra = extraUnitsFor(await billableUnits(this.admin, tenantId), includedUnits);
    if (extra === 0) return [];
    const addon = await this.admin.subscriptionAddon.findUnique({
      where: { slug: EXTRA_UNITS_ADDON_SLUG },
    });
    if (!addon) return [];
    const price = await this.ensureStripePrice(addon);
    const frozenCents = frozenUnitPrice != null ? Math.round(frozenUnitPrice * 100) : null;
    if (frozenCents != null && frozenCents !== Math.round(num(addon.priceMonthly) * 100)) {
      const product = (
        await this.admin.subscriptionAddon.findUnique({
          where: { id: addon.id },
          select: { stripeProductId: true },
        })
      )?.stripeProductId;
      if (product) {
        return [
          {
            price_data: {
              currency: 'eur',
              product,
              unit_amount: frozenCents,
              recurring: { interval: 'month' },
            },
            quantity: extra,
          },
        ];
      }
    }
    return [{ price, quantity: extra }];
  }

  /**
   * Tarea diaria: pone al día los trasteros de más de las cuentas por trastero
   * (y quita los que quedaron de cuentas que ya no lo son).
   */
  async syncAllExtraUnits(): Promise<number> {
    const [subs, leftovers] = await Promise.all([
      this.admin.tenantSubscription.findMany({
        where: { plan: { includedUnits: { not: null } }, tenant: { deletedAt: null } },
        select: { tenantId: true },
      }),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { addon: { isSystem: true } },
        select: { tenantId: true },
      }),
    ]);
    const ids = new Set([...subs, ...leftovers].map((s) => s.tenantId));
    let changed = 0;
    for (const tenantId of ids) {
      try {
        if (await this.syncExtraUnits(tenantId)) changed += 1;
      } catch (err) {
        this.logger.warn(`[basic] trasteros de más de ${tenantId}: ${String(err)}`);
      }
    }
    return changed;
  }

  /**
   * Tras un cambio de plan: quita los extras que el plan nuevo ya incluye o que
   * no se pueden tener en él (p. ej. el segundo usuario de Basic) y avisa al
   * cliente; fija ya los trasteros de más si el plan nuevo es por trastero.
   */
  async reconcileAfterPlanChange(tenantId: string): Promise<string[]> {
    const removed = await this.reconcileRedundantAddons(tenantId);
    await this.syncExtraUnits(tenantId);
    return removed;
  }

  /**
   * Quita los extras que ya no hacen falta: su función ya la da el plan (o la
   * trae consigo el plan u otro extra, como SEO Avanzado con SEO local), no se
   * pueden tener en el plan, o son de capacidad que el plan ya da ilimitada.
   * Un extra con meses sin pagar queda cancelado con su deuda (decisión 9). Si
   * Stripe no deja quitar uno, sigue con los demás y avisa al super admin (antes
   * cortaba a medias: el tenant recibía un 502 con el plan ya cambiado).
   */
  async reconcileRedundantAddons(tenantId: string): Promise<string[]> {
    const ctx = await this.planContext(tenantId);
    const rows = await this.admin.tenantSubscriptionAddon.findMany({
      where: { tenantId, cancelledAt: null },
      include: { addon: true },
      orderBy: { createdAt: 'asc' },
    });
    const removed: string[] = [];
    const failed: string[] = [];
    const prepaid: string[] = [];
    const now = Date.now();
    for (const r of rows) {
      if (r.addon.isSystem) continue;
      const covered = await this.coveredFeatures(tenantId, r.id);
      const included = !!r.addon.feature && covered.has(r.addon.feature);
      if (!included && addonFitsPlan(r.addon, ctx.planSlug) && !capacityUnneeded(r.addon, ctx)) {
        continue;
      }
      try {
        // Pagado a mano por adelantado: se deja constancia para abonarlo si procede.
        if (
          r.billingMode !== 'stripe' &&
          !r.suspendedAt &&
          r.nextChargeAt &&
          r.nextChargeAt.getTime() > now
        ) {
          prepaid.push(`${r.addon.name} (pagado hasta el ${spanishDate(r.nextChargeAt)})`);
        }
        await this.remove(tenantId, r.id);
        removed.push(r.addon.name);
      } catch (err) {
        this.logger.warn(
          `[extras] no se pudo quitar ${r.addon.name} de ${tenantId}: ${String(err)}`,
        );
        failed.push(r.addon.name);
      }
    }
    if (removed.length > 0) {
      await this.admin.notification
        .create({
          data: {
            tenantId,
            type: 'billing.addons_removed',
            title:
              removed.length === 1
                ? `Ya no pagas aparte «${removed[0]}»`
                : `Ya no pagas aparte ${removed.length} extras`,
            body: `Ya no te hacen falta: ${removed.join(', ')}.`,
            link: '/settings/saas-billing',
          },
        })
        .catch(() => undefined);
    }
    if (prepaid.length > 0 || failed.length > 0) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      const parts = [
        prepaid.length
          ? `Quitados con meses ya pagados: ${prepaid.join(', ')}. Abónalos si procede.`
          : '',
        failed.length
          ? `Stripe no dejó quitar: ${failed.join(', ')}. Quítalos a mano en la ficha o en Stripe.`
          : '',
      ].filter(Boolean);
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_addons.reconciled',
            title: `Extras que ya no hacían falta: ${tenant?.name ?? 'un tenant'}`,
            body: parts.join(' '),
            link: `/admin/tenants/${tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }
    return removed;
  }

  /**
   * Funciones que el tenant tiene sin pagar el extra `exceptRowId`: las de su
   * plan, las que estas traen consigo y las que traen consigo sus otros extras
   * activos (SEO Avanzado trae SEO local). Es lo que decide si un extra «ya lo
   * incluye» y no se ofrece, no se asigna ni se cobra dos veces.
   */
  private async coveredFeatures(tenantId: string, exceptRowId?: string): Promise<Set<string>> {
    const [{ planFeatures }, rows] = await Promise.all([
      this.planContext(tenantId),
      this.admin.tenantSubscriptionAddon.findMany({
        where: {
          tenantId,
          suspendedAt: null,
          ...(exceptRowId ? { id: { not: exceptRowId } } : {}),
        },
        select: { addon: { select: { feature: true } } },
      }),
    ]);
    const set = new Set<string>(planFeatures);
    const bring = (f: string | null) => {
      for (const i of INCLUDED_FEATURES[f as TenantFeature] ?? []) set.add(i);
    };
    for (const f of planFeatures) bring(f);
    for (const r of rows) bring(r.addon.feature);
    return set;
  }

  // ---- self-service del tenant ----

  /** Add-ons del tenant + catálogo disponible (activos que aún no tiene). */
  async selfServiceView(tenantId: string): Promise<TenantSelfAddonsDto> {
    const [summary, catalog] = await Promise.all([
      this.billingSummary(tenantId),
      this.admin.subscriptionAddon.findMany({
        where: { isActive: true },
        orderBy: [{ name: 'asc' }],
      }),
    ]);
    const owned = new Set(summary.addons.map((a) => a.addonId));
    const ctx = await this.planContext(tenantId);
    const { billingExempt, planSlug } = ctx;
    // Lo que ya tiene sin pagar el extra: su plan y lo que traen consigo el
    // plan y sus otros extras (con SEO Avanzado no se ofrece SEO local).
    const covered = await this.coveredFeatures(tenantId);
    // Las consultas extra del asistente solo tienen sentido con el asistente
    // del panel o con SEO Avanzado (su asistente gasta las mismas consultas).
    const hasAi =
      (await tenantHasFeature(this.admin, tenantId, 'ai_assistant')) ||
      (await tenantHasFeature(this.admin, tenantId, 'seo_advanced'));
    const notOwned = catalog.filter(
      (a) =>
        !owned.has(a.id) &&
        !a.isSystem &&
        addonFitsPlan(a, planSlug) &&
        (hasAi || !(a.grantsAiQueries && a.grantsAiQueries > 0)),
    );
    const inPlan = (a: { feature: string | null }) => !!a.feature && covered.has(a.feature);
    const available = notOwned.filter((a) => !inPlan(a)).map((a) => this.toCatalogDto(a));
    const includedInPlan = notOwned.filter(inPlan).map((a) => this.toCatalogDto(a));
    // Las `notes` de la asignación son internas del super admin: no exponerlas al
    // tenant en su self-service.
    const tenantSummary = {
      ...summary,
      addons: summary.addons.map((a) => ({ ...a, notes: null })),
    };
    const trialRows = await this.admin.tenantFeatureOverride.findMany({
      where: {
        tenantId,
        source: 'trial',
        trialAddonId: { not: null },
        expiresAt: { gt: new Date() },
      },
      select: { trialAddonId: true, expiresAt: true },
    });
    const trials = trialRows.map((t) => ({
      addonId: t.trialAddonId!,
      expiresAt: t.expiresAt!.toISOString(),
    }));
    const tried = await this.admin.tenantAddonTrial.findMany({
      where: { tenantId },
      select: { addonId: true },
    });
    return {
      summary: tenantSummary,
      available,
      includedInPlan,
      billingExempt,
      trials,
      triedAddonIds: tried.map((t) => t.addonId),
      addonCharging:
        ctx.billingMode === 'sepa' || ctx.billingMode === 'redsys' ? 'with_plan' : 'separately',
      canContract: contractBlock(ctx) === null,
    };
  }

  /** Nombre del extra de una asignación del tenant (para el registro de bajas). */
  async assignmentName(tenantId: string, assignmentId: string): Promise<string | null> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: assignmentId, tenantId },
      select: { addon: { select: { name: true } } },
    });
    return row?.addon.name ?? null;
  }

  /**
   * Prueba gratis de un extra durante `days` días: activa su función con fecha
   * de fin. Al contratarlo pasa a ser el extra de siempre; si no, la tarea de
   * caducidades lo quita y avisa al tenant.
   */
  async startTrial(
    tenantId: string,
    addonId: string,
    days: number,
    opts: { source?: 'admin' | 'self'; userId?: string } = {},
  ): Promise<{ feature: string; expiresAt: string }> {
    const addon = await this.findAddon(addonId);
    if (!addon.isActive || addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_not_available',
        message: 'Este extra está desactivado en el catálogo.',
      });
    }
    if (!addon.feature || !(TenantFeatures as readonly string[]).includes(addon.feature)) {
      throw new BadRequestException({
        code: 'addon_without_feature',
        message: 'Este extra no activa ninguna función: no tiene prueba gratis.',
      });
    }
    const [row, existing, ctx, covered] = await Promise.all([
      this.admin.tenantSubscriptionAddon.findUnique({
        where: { tenantId_addonId: { tenantId, addonId } },
        select: { suspendedAt: true },
      }),
      this.admin.tenantFeatureOverride.findUnique({
        where: { tenantId_feature: { tenantId, feature: addon.feature } },
        select: { source: true, enabled: true, expiresAt: true },
      }),
      this.planContext(tenantId),
      this.coveredFeatures(tenantId),
    ]);
    // También suspendido (por impago) o cancelado con deuda: si no, una prueba
    // le devolvía la función justo después de quitársela por no pagarla.
    if (row?.suspendedAt) {
      throw new BadRequestException({
        code: 'addon_suspended',
        message: 'Este extra está suspendido por un pago pendiente: no tiene prueba gratis.',
      });
    }
    if (row || existing?.source === 'addon') {
      throw new BadRequestException({
        code: 'addon_already_assigned',
        message: 'El tenant ya tiene este extra contratado.',
      });
    }
    if (covered.has(addon.feature)) {
      throw new BadRequestException({
        code: 'feature_in_plan',
        message: 'Su plan ya incluye esta función.',
      });
    }
    assertAddonAllowed(addon, ctx.planSlug, 1);
    // Una cortesía con fecha ya pasada no cuenta (la tarea diaria la quita).
    const courtesyLive =
      existing?.source === 'manual' &&
      existing.enabled &&
      (!existing.expiresAt || existing.expiresAt.getTime() > Date.now());
    if (courtesyLive) {
      throw new BadRequestException({
        code: 'feature_already_enabled',
        message: 'Ya la tiene activada como cortesía.',
      });
    }
    // Una sola prueba gratis por extra y tenant (también desde el panel admin).
    const tried = await this.admin.tenantAddonTrial.count({
      where: { tenantId, addonId: addon.id },
    });
    if (tried > 0) {
      throw new ConflictException({
        code: 'addon_trial_used',
        message: 'Ya tuvo una prueba gratis de este extra: no se le puede dar otra.',
      });
    }
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    await this.admin.tenantFeatureOverride.upsert({
      where: { tenantId_feature: { tenantId, feature: addon.feature } },
      create: {
        tenantId,
        feature: addon.feature,
        enabled: true,
        source: 'trial',
        expiresAt,
        trialAddonId: addon.id,
      },
      update: {
        enabled: true,
        source: 'trial',
        expiresAt,
        trialAddonId: addon.id,
        expiryNotifiedAt: null,
      },
    });
    // Constancia de la prueba (se conserva al caducar): el autoservicio solo
    // permite una por extra y negocio.
    await this.admin.tenantAddonTrial.upsert({
      where: { tenantId_addonId: { tenantId, addonId: addon.id } },
      create: {
        tenantId,
        addonId: addon.id,
        source: opts.source ?? 'admin',
        startedByUserId: opts.userId ?? null,
        expiresAt,
      },
      update: { startedAt: new Date(), expiresAt },
    });
    return { feature: addon.feature, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Prueba gratis que activa el propio negocio (desde una novedad): una sola
   * por extra y negocio (409 `addon_trial_used`), con los días de siempre.
   * Avisa al super admin.
   */
  async selfStartTrial(
    tenantId: string,
    addonId: string,
    userId: string,
  ): Promise<{ feature: string; expiresAt: string }> {
    // Con un pago pendiente (cuota atrasada o un extra suspendido o cancelado
    // por impago) no se abren pruebas: primero se regulariza.
    const [sub, unpaidAddons] = await Promise.all([
      this.admin.tenantSubscription.findUnique({ where: { tenantId }, select: { status: true } }),
      this.admin.tenantSubscriptionAddon.count({
        where: { tenantId, suspendedAt: { not: null } },
      }),
    ]);
    if (sub?.status === 'past_due' || unpaidAddons > 0) {
      throw new ConflictException({
        code: 'payment_pending',
        message: 'Tienes un pago pendiente: regulariza antes de probar otros extras.',
      });
    }
    // Una prueba por función: probar otro extra que da lo mismo tampoco vale.
    const addon = await this.findAddon(addonId);
    const [tried, running] = await Promise.all([
      this.admin.tenantAddonTrial.findMany({ where: { tenantId }, select: { addonId: true } }),
      this.admin.tenantFeatureOverride.findMany({
        where: { tenantId, trialAddonId: { not: null } },
        select: { trialAddonId: true },
      }),
    ]);
    const triedIds = [...tried.map((t) => t.addonId), ...running.map((t) => t.trialAddonId!)];
    const sameFeature =
      triedIds.length > 0 &&
      (triedIds.includes(addonId) ||
        (addon.feature != null &&
          (await this.admin.subscriptionAddon.count({
            where: { id: { in: triedIds }, feature: addon.feature },
          })) > 0));
    if (sameFeature) {
      throw new ConflictException({
        code: 'addon_trial_used',
        message: 'Ya has probado este extra. Para seguir usándolo, contrátalo.',
      });
    }
    const result = await this.startTrial(tenantId, addonId, SELF_ADDON_TRIAL_DAYS, {
      source: 'self',
      userId,
    });
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_addon.self_trial_started',
          title: 'Prueba gratis activada por un tenant',
          body: `${tenant?.name ?? 'Un tenant'} ha activado ${SELF_ADDON_TRIAL_DAYS} días de prueba de «${addon.name}» desde Novedades.`,
          link: `/admin/tenants/${tenantId}`,
        },
      })
      .catch(() => undefined);
    return result;
  }

  /** Funciones que incluye el plan del tenant y si su cuenta está exenta. */
  private async planContext(tenantId: string): Promise<PlanContext> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        billingExempt: true,
        status: true,
        subscription: {
          select: {
            status: true,
            billingMode: true,
            plan: {
              select: {
                slug: true,
                tenantFeatures: true,
                maxUnits: true,
                maxFacilities: true,
                maxUsers: true,
              },
            },
          },
        },
      },
    });
    const plan = tenant?.subscription?.plan;
    return {
      planFeatures: plan ? resolvePlanFeatures(plan) : [],
      billingExempt: tenant?.billingExempt ?? false,
      planSlug: plan?.slug ?? null,
      planLimits: plan
        ? { units: plan.maxUnits, facilities: plan.maxFacilities, users: plan.maxUsers }
        : null,
      tenantStatus: tenant?.status ?? null,
      subscriptionStatus: tenant?.subscription?.status ?? null,
      billingMode: tenant?.subscription?.billingMode ?? null,
    };
  }

  /** Contratación por el tenant: solo add-ons ACTIVOS del catálogo, quantity>=1. */
  async selfAssign(tenantId: string, addonId: string, quantity = 1): Promise<TenantSelfAddonsDto> {
    // Con la cuenta suspendida por impago o en solo lectura puede pagar y
    // regularizar, pero no contratar funciones nuevas.
    const block = contractBlock(await this.planContext(tenantId));
    if (block) throw new ForbiddenException(block);
    const addon = await this.findAddon(addonId);
    if (!addon.isActive) {
      throw new BadRequestException({
        code: 'addon_not_available',
        message: 'Add-on no disponible',
      });
    }
    const existing = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { tenantId_addonId: { tenantId, addonId } },
      select: { suspendedAt: true, cancelledAt: true },
    });
    if (existing) {
      // Un add-on suspendido por impago (o cancelado con meses sin pagar) NO se
      // reactiva por self-service: sería escapar de la deuda.
      if (existing.suspendedAt) {
        throw new BadRequestException({
          code: 'addon_suspended',
          message: existing.cancelledAt
            ? 'Tienes un pago pendiente de este extra: págalo o escríbenos antes de volver a contratarlo.'
            : 'Este extra está suspendido por un pago pendiente. Contacta para regularizarlo.',
        });
      }
      // Ya lo tiene contratado: re-contratar pisaría el precio congelado, la
      // cantidad o las notas que pudo fijar el super admin → 409.
      throw new ConflictException({
        code: 'addon_already_assigned',
        message: 'Ya tienes este extra contratado.',
      });
    }
    await this.assign(tenantId, { addonId, quantity });
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true },
    });
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_addon.self_assigned',
          title: 'Extra contratado por un tenant',
          body: `${tenant?.name ?? 'Un tenant'} ha contratado «${addon.name}» desde su panel.`,
          link: `/admin/tenants/${tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
    return this.selfServiceView(tenantId);
  }

  async selfRemove(tenantId: string, tenantAddonId: string): Promise<TenantSelfAddonsDto> {
    const existing = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      select: {
        suspendedAt: true,
        priceMonthly: true,
        quantity: true,
        notes: true,
        addon: {
          select: {
            name: true,
            priceMonthly: true,
            grantsUnits: true,
            grantsFacilities: true,
            grantsUsers: true,
            isSystem: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    }
    if (existing.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Este importe depende de tus trasteros: no se quita a mano.',
      });
    }
    // No permitir que el tenant "cancele" un add-on suspendido para borrar la
    // deuda pendiente; debe regularizar primero (el admin lo quita si procede).
    if (existing.suspendedAt) {
      throw new BadRequestException({
        code: 'addon_suspended',
        message: 'Este extra está suspendido por un pago pendiente. Contacta para regularizarlo.',
      });
    }
    // Si es un add-on de capacidad y el tenant ya usa más de lo que su plan
    // permitiría sin él, no dejar cancelar (evita quedarse por encima del límite
    // sin pagar el extra que lo habilitaba).
    await this.assertCapacityRemovable(tenantId, existing);
    // Si el add-on tenía configuración especial del admin (precio negociado,
    // cantidad>1 o notas internas), avisar al super admin de la cancelación.
    await this.notifyManagedAddonRemoval(tenantId, existing);

    // Con meses sin pagar, cancelar no borra la deuda: queda anotada hasta que
    // la pague (decisión 9). Se avisa al super admin para que la cobre.
    const kept = await this.remove(tenantId, tenantAddonId);
    const left = kept.addons.find((a) => a.id === tenantAddonId);
    if (left?.cancelled && (left.pendingAmount ?? 0) > 0) {
      const tenant = await this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true },
      });
      await this.admin.superAdminNotification
        .create({
          data: {
            type: 'saas_addon.cancelled_with_debt',
            title: 'Extra cancelado con un pago pendiente',
            body: `${tenant?.name ?? 'Un tenant'} ha cancelado «${existing.addon.name}» debiendo ${eurText(left.pendingAmount ?? 0)}. Sigue en Cobros pendientes hasta que se cobre o se condone.`,
            link: `/admin/tenants/${tenantId}?tab=payments`,
          },
        })
        .catch(() => undefined);
    }
    return this.selfServiceView(tenantId);
  }

  /** Bloquea cancelar un add-on de capacidad si el tenant quedaría sobre el límite. */
  private async assertCapacityRemovable(
    tenantId: string,
    row: {
      quantity: number;
      addon: {
        grantsUnits: number | null;
        grantsFacilities: number | null;
        grantsUsers: number | null;
      };
    },
  ): Promise<void> {
    const grants = {
      units: (row.addon.grantsUnits ?? 0) * row.quantity,
      facilities: (row.addon.grantsFacilities ?? 0) * row.quantity,
      users: (row.addon.grantsUsers ?? 0) * row.quantity,
    };
    if (grants.units === 0 && grants.facilities === 0 && grants.users === 0) return; // no es de capacidad

    const [limits, units, facilities, activeUsers, pendingInvites] = await Promise.all([
      this.limits.resolveLimits(tenantId), // límite CON este add-on
      // Como el límite: sin los trasteros de locales borrados.
      billableUnits(this.admin, tenantId),
      this.admin.facility.count({ where: { tenantId, deletedAt: null } }),
      this.admin.user.count({ where: { tenantId, isActive: true } }),
      this.admin.invitation.count({
        where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      }),
    ]);
    const usage = { units, facilities, users: activeUsers + pendingInvites };
    const labels = { units: 'trasteros', facilities: 'locales', users: 'usuarios' } as const;
    for (const res of ['units', 'facilities', 'users'] as const) {
      const limit = limits[res];
      if (limit === null) continue; // ilimitado en el plan: cancelar no rompe nada
      const limitWithout = limit - grants[res];
      if (usage[res] > limitWithout) {
        throw new ConflictException({
          code: 'addon_capacity_in_use',
          message: `No puedes cancelar este extra: usas ${usage[res]} ${labels[res]} y sin él tu límite sería ${limitWithout}. Reduce primero o contacta con soporte.`,
          details: { resource: res, usage: usage[res], limitWithout },
        });
      }
    }
  }

  /** Avisa al super admin si el tenant cancela un add-on con config especial. */
  private async notifyManagedAddonRemoval(
    tenantId: string,
    row: {
      priceMonthly: Prisma.Decimal;
      quantity: number;
      notes: string | null;
      addon: { name: string; priceMonthly: Prisma.Decimal };
    },
  ): Promise<void> {
    const isManaged =
      row.quantity > 1 ||
      row.notes !== null ||
      num(row.priceMonthly) !== num(row.addon.priceMonthly);
    if (!isManaged) return;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_addon.self_removed',
          title: 'Extra gestionado cancelado por el tenant',
          body: `Un tenant canceló el extra «${row.addon.name}», que tenía configuración especial (precio negociado, cantidad o notas). Revísalo si procede.`,
          link: `/admin/tenants/${tenantId}`,
        },
      })
      .catch(() => undefined);
  }

  async assign(tenantId: string, input: AssignAddonInput): Promise<TenantBillingSummaryDto> {
    const addon = await this.findAddon(input.addonId);
    if (addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Este extra lo calcula la plataforma con los trasteros del cliente.',
      });
    }
    if (!addon.isActive) {
      throw new BadRequestException({
        code: 'addon_not_available',
        message: 'Este extra está desactivado en el catálogo.',
      });
    }
    assertAddonAllowed(addon, (await this.planContext(tenantId)).planSlug, input.quantity);
    // Reasignar pisaba el precio pactado y la nota, y reactivaba uno suspendido
    // (también una aprobación ejecutada días después): se cambia con «Editar».
    const existing = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { tenantId_addonId: { tenantId, addonId: input.addonId } },
      select: { suspendedAt: true, cancelledAt: true },
    });
    if (existing) {
      throw new ConflictException({
        code: 'addon_already_assigned',
        message: existing.cancelledAt
          ? 'Tiene un pago pendiente de este extra: cóbralo o condona la deuda antes de volver a asignarlo.'
          : existing.suspendedAt
            ? 'Ya lo tiene, suspendido por impago: cóbralo o reactívalo desde su fila.'
            : 'Ya tiene este extra: cambia la cantidad o el precio con «Editar».',
      });
    }
    // Lo que ya incluye su plan (o trae consigo otro extra suyo) no se cobra aparte.
    if (addon.feature && (await this.coveredFeatures(tenantId)).has(addon.feature)) {
      throw new BadRequestException({
        code: 'addon_included_in_plan',
        message: 'El plan (u otro extra) ya incluye esta función: no hace falta pagarla aparte.',
      });
    }
    // Las consultas extra de IA solo sirven con el asistente o con SEO Avanzado.
    if (
      addon.grantsAiQueries &&
      addon.grantsAiQueries > 0 &&
      !(await tenantHasFeature(this.admin, tenantId, 'ai_assistant')) &&
      !(await tenantHasFeature(this.admin, tenantId, 'seo_advanced'))
    ) {
      throw new BadRequestException({
        code: 'addon_requires_ai_assistant',
        message: 'Este extra amplía las consultas de IA y no tiene el asistente ni SEO Avanzado.',
      });
    }
    // Sin precio negociado, el del tramo que alcanza la cantidad (congelado).
    const price =
      input.priceMonthly ??
      addonUnitPrice(
        num(addon.priceMonthly),
        parseAddonPriceTiers(addon.priceTiers),
        input.quantity,
      );
    // En prueba (o en solo lectura) un extra no se cobra hasta que pague el
    // plan: su primer cobro lo pone el pago del plan (decisión del 03-12).
    const firstCharge = (await this.paysPlan(tenantId)) ? new Date() : null;
    try {
      await this.admin.tenantSubscriptionAddon.create({
        data: {
          tenantId,
          addonId: input.addonId,
          priceMonthly: price,
          quantity: input.quantity,
          notes: input.notes ?? null,
          // Programa el primer cobro para ya (aparece en la bandeja «Hoy»).
          nextChargeAt: firstCharge,
        },
      });
    } catch (err) {
      // Doble clic: la segunda petición choca con la única (tenant, extra).
      if ((err as { code?: string }).code === 'P2002') {
        throw new ConflictException({
          code: 'addon_already_assigned',
          message: 'Ya tiene este extra.',
        });
      }
      throw err;
    }
    // Reconcilia la feature del add-on (activa el override si procede).
    await this.reconcileFeatureOverride(tenantId, addon.feature);
    // Si trae consigo otras funciones (SEO Avanzado → SEO local), los extras de
    // esas funciones ya no hacen falta: se dan de baja con aviso.
    if (addon.feature && (INCLUDED_FEATURES[addon.feature as TenantFeature]?.length ?? 0) > 0) {
      await this.reconcileRedundantAddons(tenantId);
    }
    return this.billingSummary(tenantId);
  }

  /**
   * Edita un extra asignado: cantidad, precio negociado, nota y próximo cobro.
   * En Stripe la cantidad se sincroniza con su línea; el precio y la fecha los
   * lleva Stripe (hay que pasarlo antes a cobro manual).
   */
  async updateAssignment(
    tenantId: string,
    tenantAddonId: string,
    input: UpdateTenantAddonInput,
  ): Promise<TenantBillingSummaryDto> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      include: { addon: true },
    });
    if (!row) throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    if (row.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Este extra lo calcula la plataforma con los trasteros del cliente.',
      });
    }
    const onStripe = row.billingMode === 'stripe';
    if (
      onStripe &&
      input.priceMonthly !== undefined &&
      input.priceMonthly !== num(row.priceMonthly)
    ) {
      throw new BadRequestException({
        code: 'addon_price_on_stripe',
        message:
          'Se cobra por Stripe con el precio del catálogo: pásalo a cobro manual para negociar el precio.',
      });
    }
    if (onStripe && input.nextChargeAt !== undefined) {
      throw new BadRequestException({
        code: 'addon_date_on_stripe',
        message: 'Se cobra con la suscripción de Stripe: la fecha la pone Stripe.',
      });
    }
    const quantityChanged = input.quantity !== undefined && input.quantity !== row.quantity;
    if (row.cancelledAt && (quantityChanged || input.priceMonthly !== undefined)) {
      throw new BadRequestException({
        code: 'addon_cancelled',
        message: 'Está cancelado con un pago pendiente: solo se cobra o se condona.',
      });
    }
    if (quantityChanged) {
      assertAddonAllowed(row.addon, (await this.planContext(tenantId)).planSlug, input.quantity!);
    }
    // Tramos por cantidad: al cambiar la cantidad, el precio lo pone el tramo
    // (como al asignarlo), salvo que tuviera un precio pactado distinto del de
    // su tramo o que el admin escriba otro precio ahora.
    let priceMonthly = input.priceMonthly;
    const priceUnchanged =
      priceMonthly === undefined ||
      Math.round(priceMonthly * 100) === Math.round(num(row.priceMonthly) * 100);
    if (quantityChanged && priceUnchanged) {
      const tiers = parseAddonPriceTiers(row.addon.priceTiers);
      const base = num(row.addon.priceMonthly);
      const tierBefore = addonUnitPrice(base, tiers, row.quantity);
      if (Math.round(tierBefore * 100) === Math.round(num(row.priceMonthly) * 100)) {
        priceMonthly = addonUnitPrice(base, tiers, input.quantity!);
      }
    }
    if (onStripe && priceMonthly !== undefined && priceMonthly !== num(row.priceMonthly)) {
      // En Stripe se cobra el Price de tarifa por unidad: el precio por tramo no
      // se puede llevar allí.
      throw new BadRequestException({
        code: 'addon_price_on_stripe',
        message:
          'Con esta cantidad le toca otro precio por tramo y Stripe cobra la tarifa: pásalo antes a cobro manual.',
      });
    }
    // En Stripe la cantidad se cambia primero allí: si Stripe falla, no se
    // guarda (antes quedaba la cantidad nueva aquí y Stripe cobraba la antigua).
    if (onStripe && row.stripeSubscriptionItemId && quantityChanged) {
      await this.syncStripeItemQuantity(row.stripeSubscriptionItemId, input.quantity!);
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: tenantAddonId },
      data: {
        ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
        ...(priceMonthly !== undefined ? { priceMonthly } : {}),
        ...(input.notes !== undefined ? { notes: input.notes || null } : {}),
        ...(input.nextChargeAt !== undefined
          ? {
              nextChargeAt: input.nextChargeAt
                ? new Date(`${input.nextChargeAt}T09:00:00.000Z`)
                : null,
            }
          : {}),
      },
    });
    return this.billingSummary(tenantId);
  }

  /**
   * Quita un extra. Con meses sin pagar no se borra (decisión 9): queda
   * «cancelado con deuda» (suspendido, sin función, fuera del MRR) y sigue en
   * Cobros pendientes y en el estado de cuenta hasta que se cobre (entonces se
   * borra solo) o se condone (`forgiveDebt`, solo el super admin).
   */
  async remove(
    tenantId: string,
    tenantAddonId: string,
    opts: { forgiveDebt?: boolean } = {},
  ): Promise<TenantBillingSummaryDto> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      include: { addon: { select: { feature: true, isSystem: true } } },
    });
    if (!row) throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    if (row.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Los trasteros de más los calcula la plataforma con los trasteros del cliente.',
      });
    }
    if (row.cancelledAt && !opts.forgiveDebt) {
      throw new BadRequestException({
        code: 'addon_already_cancelled',
        message: 'Ya está cancelado con un pago pendiente: cóbralo o condona la deuda.',
      });
    }
    const debt = opts.forgiveDebt ? null : await this.debtOnCancel(tenantId, row);
    // Modo Stripe: borra también el subscription item (crédito prorrateado).
    if (row.billingMode === 'stripe' && row.stripeSubscriptionItemId) {
      await this.deleteStripeItem(row.stripeSubscriptionItemId);
    }
    if (debt) {
      const now = new Date();
      await this.admin.tenantSubscriptionAddon.update({
        where: { id: tenantAddonId },
        data: {
          cancelledAt: now,
          // Ya suspendido: su deuda se congeló entonces y no sigue sumando.
          suspendedAt: row.suspendedAt ?? now,
          billingMode: 'manual',
          stripeSubscriptionItemId: null,
          ...(debt.from ? { nextChargeAt: debt.from } : {}),
        },
      });
    } else {
      await this.admin.tenantSubscriptionAddon.delete({ where: { id: tenantAddonId } });
    }
    await this.reconcileFeatureOverride(tenantId, row.addon.feature);
    return this.billingSummary(tenantId);
  }

  /**
   * Si al cancelar un extra le quedan meses por pagar (null = nada). Un extra se
   * paga por meses empezados, por la vía que sea:
   * - cobro aparte (pago a mano): los meses vencidos de la definición única;
   * - suspendido: la deuda que se congeló al suspenderlo;
   * - en la cuota (SEPA o tarjeta guardada): si aún no ha entrado en ningún
   *   cargo (pago del plan o adeudo preparado) desde que se contrató, debe el
   *   mes en curso (`from` = desde cuándo). Si ya entró, ese cargo lo cubre
   *   aunque se cancele antes de cobrarse (la remesa preparada lo cobra igual).
   * Contratado hace menos de un día y sin ningún cobro: nada (un error al
   * contratar no cuesta un mes).
   */
  private async debtOnCancel(
    tenantId: string,
    row: {
      id: string;
      billingMode: string;
      createdAt: Date;
      nextChargeAt: Date | null;
      suspendedAt: Date | null;
    },
  ): Promise<{ from?: Date } | null> {
    if (row.billingMode === 'stripe') return null;
    const now = new Date();
    const recent = now.getTime() - row.createdAt.getTime() < CANCEL_GRACE_MS;
    if (row.suspendedAt) {
      return (await this.addonDues(tenantId, now)).get(row.id)?.overdue ? {} : null;
    }
    const ctx = await this.planContext(tenantId);
    if (ctx.billingExempt || !(await this.paysPlan(tenantId))) return null;
    if (ctx.billingMode === 'sepa' || ctx.billingMode === 'redsys') {
      if (recent) return null;
      // Pagado por adelantado a mano hasta una fecha futura: no debe nada.
      if (row.nextChargeAt && row.nextChargeAt.getTime() > now.getTime()) return null;
      const [planPayment, sepaItem] = await Promise.all([
        this.admin.tenantSubscriptionPayment.findFirst({
          where: {
            tenantId,
            extendedPeriod: true,
            status: { in: ['paid', 'partially_refunded'] },
            createdAt: { gte: row.createdAt },
          },
          select: { id: true },
        }),
        this.admin.platformSepaRemittanceItem.findFirst({
          where: {
            tenantId,
            itemStatus: { in: ['pending', 'collected'] },
            remittance: { createdAt: { gte: row.createdAt } },
          },
          select: { id: true },
        }),
      ]);
      if (planPayment || sepaItem) return null;
      return { from: row.nextChargeAt ?? row.createdAt };
    }
    const owed = (await this.addonDues(tenantId, now)).get(row.id)?.overdue;
    if (!owed) return null;
    if (recent) {
      const charged = await this.admin.tenantSubscriptionPayment.count({
        where: { tenantId, extendedPeriod: false, createdAt: { gte: row.createdAt } },
      });
      if (charged === 0) return null;
    }
    return {};
  }

  /**
   * Suspende un add-on por impago (reversible): desactiva su feature y deja de
   * contar al MRR y a la capacidad; los datos ya creados NO se tocan. Sale de la
   * bandeja de cobros del «Hoy». Su deuda no se borra (decisión 9): se congela
   * hoy (conserva su fecha de cobro) y sigue en Cobros pendientes.
   */
  async suspend(tenantId: string, tenantAddonId: string): Promise<TenantBillingSummaryDto> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      include: { addon: { select: { feature: true, isSystem: true } } },
    });
    if (!row) throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    if (row.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Los trasteros de más los calcula la plataforma con los trasteros del cliente.',
      });
    }
    if (row.suspendedAt) {
      throw new BadRequestException({ code: 'already_suspended', message: 'Ya está suspendido' });
    }
    // Si estaba en modo Stripe, se retira el subscription item (deja de cobrarse)
    // y baja a modo manual: al reactivar vuelve a la bandeja «Hoy» (el operador
    // re-activa el cobro por Stripe si quiere).
    const onStripe = row.billingMode === 'stripe';
    if (onStripe && row.stripeSubscriptionItemId) {
      await this.deleteStripeItem(row.stripeSubscriptionItemId);
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: tenantAddonId },
      data: {
        suspendedAt: new Date(),
        // La fecha de cobro es su deuda: se conserva (lo de Stripe lo cobra Stripe).
        ...(onStripe ? { nextChargeAt: null } : {}),
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
      },
    });
    await this.reconcileFeatureOverride(tenantId, row.addon.feature);
    return this.billingSummary(tenantId);
  }

  /**
   * Enforcement de add-ons de cobro MANUAL: suspende los que llevan impagos más
   * de `suspendDays` desde su `next_charge_at` (mismo umbral que la suspensión
   * del plan). Solo actúa si el dunning del SaaS está activado (igual que la
   * suspensión del plan; sin dunning, el operador gestiona a mano desde «Hoy»).
   * Excluye exentos y los de Stripe (esos los cobra Stripe). Best-effort por
   * add-on. Devuelve cuántos suspendió.
   */
  async suspendLapsedManualAddons(
    now = new Date(),
    opts: { skipTenantIds?: Set<string>; dryRun?: boolean } = {},
  ): Promise<number> {
    const settings = await this.admin.platformDunningSettings.findFirst();
    if (!settings?.enabled) return 0;
    const cutoff = new Date(now.getTime() - settings.suspendDays * 24 * 60 * 60 * 1000);
    // La deuda de cada extra la decide la definición única: en prueba o en
    // solo lectura no se cobra (y no se suspende), ni a un tenant dado de baja.
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        // Con la cuota domiciliada o cobrada sola con tarjeta, los extras van
        // en el mismo cargo: su impago es el de la suscripción.
        billingMode: { notIn: ['sepa', 'redsys'] },
        tenant: {
          deletedAt: null,
          billingExempt: false,
          status: { notIn: ['trial', 'cancelled'] },
          subscriptionAddons: {
            some: {
              billingMode: { not: 'stripe' },
              addon: { isSystem: false },
              suspendedAt: null,
              nextChargeAt: { lt: cutoff },
            },
          },
        },
      },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    const { dues } = await computeDues(this.admin, subs, now);
    let suspended = 0;
    for (const sub of subs) {
      // Con una promesa de pago vigente no se le quita nada.
      if (opts.skipTenantIds?.has(sub.tenantId)) continue;
      // Como la cuota: el plazo cuenta desde que se activó el escalado (al
      // activarlo no se suspende de golpe todo lo que ya pasaba del plazo).
      const enabledAt = settings.enabledAt?.getTime() ?? 0;
      const lapsed = (dues.get(sub.tenantId)?.addons ?? []).filter(
        (a) =>
          !a.frozen &&
          a.overdue &&
          Math.max(a.overdue.since.getTime(), enabledAt) < cutoff.getTime(),
      );
      if (opts.dryRun) {
        // Vista previa de la pantalla: solo contar.
        suspended += lapsed.length;
        continue;
      }
      const done: { name: string; amount: number }[] = [];
      for (const a of lapsed) {
        try {
          await this.suspend(sub.tenantId, a.id);
          done.push({ name: a.name, amount: a.overdue!.amount });
          suspended += 1;
        } catch (err) {
          this.logger.warn(`No se pudo auto-suspender el add-on ${a.id}: ${String(err)}`);
        }
      }
      if (done.length) await this.noticeAutoSuspended(sub.tenantId, sub.tenant.name, done);
    }
    if (suspended && !opts.dryRun) {
      this.logger.log(`Auto-suspensión: ${suspended} add-ons manuales impagados`);
    }
    return suspended;
  }

  /**
   * Aviso de los extras suspendidos solos por impago: al tenant (en su panel)
   * y al super admin. Antes se quitaba la función sin avisar a nadie.
   */
  private async noticeAutoSuspended(
    tenantId: string,
    tenantName: string,
    addons: { name: string; amount: number }[],
  ): Promise<void> {
    const names = addons.map((a) => a.name).join(', ');
    const owed = addons
      .reduce((s, a) => s + a.amount, 0)
      .toFixed(2)
      .replace('.', ',');
    await this.admin.notification
      .create({
        data: {
          tenantId,
          type: 'billing.addon_suspended',
          title:
            addons.length > 1
              ? 'Extras suspendidos por un pago pendiente'
              : `${names} suspendido por un pago pendiente`,
          body: `No hemos recibido el pago de ${names} (${owed} €). Paga lo pendiente desde Ajustes → Suscripción o escríbenos para reactivarlo.`,
          link: '/settings/saas-billing',
        },
      })
      .catch(() => undefined);
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'saas_addons.auto_suspended',
          title: `Extras suspendidos por impago: ${tenantName}`,
          body: `${names} (${owed} € sin cobrar). Se reactivan al cobrarlos desde la ficha.`,
          link: `/admin/tenants/${tenantId}?tab=payments`,
        },
      })
      .catch(() => undefined);
  }

  /** El tenant paga el plan (no está en prueba ni en solo lectura). */
  private async paysPlan(tenantId: string): Promise<boolean> {
    const t = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, subscription: { select: { status: true } } },
    });
    if (!t) return true;
    return (
      t.status !== 'trial' &&
      t.subscription?.status !== 'trial' &&
      t.subscription?.status !== 'expired'
    );
  }

  /** Reactiva un add-on suspendido: re-activa su feature y su cobro. */
  async reactivate(tenantId: string, tenantAddonId: string): Promise<TenantBillingSummaryDto> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      include: { addon: { select: { feature: true, isSystem: true } } },
    });
    if (!row) throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    if (row.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Los trasteros de más los calcula la plataforma con los trasteros del cliente.',
      });
    }
    if (!row.suspendedAt) {
      throw new BadRequestException({ code: 'not_suspended', message: 'No está suspendido' });
    }
    if (row.cancelledAt) {
      throw new BadRequestException({
        code: 'addon_cancelled',
        message: 'Está cancelado con un pago pendiente: cóbralo o condona la deuda.',
      });
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: tenantAddonId },
      data: {
        suspendedAt: null,
        nextChargeAt: reactivationNextCharge(row, new Date(), await this.paysPlan(tenantId)),
      },
    });
    await this.reconcileFeatureOverride(tenantId, row.addon.feature);
    return this.billingSummary(tenantId);
  }

  /**
   * Tras cobrar un mes de un extra suspendido o cancelado con deuda: si ya no
   * debe nada, el cancelado se borra y el suspendido se reactiva (el aviso de
   * la suspensión dice «se reactivan al cobrarlos»). Devuelve qué hizo.
   */
  async settleFrozenAddon(tenantAddonId: string): Promise<'deleted' | 'reactivated' | null> {
    const row = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { id: tenantAddonId },
      include: { addon: { select: { feature: true } } },
    });
    if (!row?.suspendedAt || !row.nextChargeAt) return null;
    // Aún debe el mes que empieza en `nextChargeAt`.
    if (row.nextChargeAt.getTime() <= row.suspendedAt.getTime()) return null;
    if (row.cancelledAt) {
      await this.admin.tenantSubscriptionAddon.delete({ where: { id: row.id } });
      await this.reconcileFeatureOverride(row.tenantId, row.addon.feature);
      return 'deleted';
    }
    await this.reactivate(row.tenantId, row.id);
    return 'reactivated';
  }

  /**
   * Tarea diaria: borra los extras cancelados cuya deuda ya está pagada (por
   * ejemplo con el pago por cuotas). Devuelve cuántos.
   */
  async purgeSettledCancelledAddons(): Promise<number> {
    const rows = await this.admin.tenantSubscriptionAddon.findMany({
      where: { cancelledAt: { not: null } },
      select: { id: true },
    });
    let done = 0;
    for (const r of rows) {
      try {
        if ((await this.settleFrozenAddon(r.id)) === 'deleted') done += 1;
      } catch (err) {
        this.logger.warn(`[extras] cancelado ${r.id}: ${String(err)}`);
      }
    }
    return done;
  }

  // ---- cobro por Stripe (subscription items) ----

  /**
   * Cambia el modo de cobro de un add-on contratado (super admin):
   * - `stripe`: añade un subscription item a la suscripción de Stripe del tenant
   *   (Stripe prorratea), sale de la bandeja de cobros manuales del «Hoy».
   * - `manual`: retira el subscription item (crédito prorrateado) y vuelve a la
   *   bandeja «Hoy».
   * Requiere que el tenant pague el plan por Stripe (si no, 400 `tenant_not_on_stripe`).
   */
  async setBillingMode(
    tenantId: string,
    tenantAddonId: string,
    mode: AddonBillingMode,
  ): Promise<TenantBillingSummaryDto> {
    const row = await this.admin.tenantSubscriptionAddon.findFirst({
      where: { id: tenantAddonId, tenantId },
      include: { addon: true },
    });
    if (!row) throw new NotFoundException({ code: 'addon_not_found', message: 'No asignado' });
    if (row.addon.isSystem) {
      throw new BadRequestException({
        code: 'addon_managed_by_platform',
        message: 'Los trasteros de más los calcula la plataforma con los trasteros del cliente.',
      });
    }
    if (row.suspendedAt) {
      throw new BadRequestException({
        code: 'addon_suspended',
        message: 'Regulariza el add-on suspendido antes de cambiar su cobro.',
      });
    }
    const current: AddonBillingMode = row.billingMode === 'stripe' ? 'stripe' : 'manual';
    if (current === mode) {
      throw new BadRequestException({ code: 'already_in_mode', message: 'Ya está en ese modo' });
    }

    if (mode === 'stripe') {
      this.assertStripeConfigured();
      const sub = await this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { stripeSubscriptionId: true, billingCycle: true },
      });
      if (!sub?.stripeSubscriptionId) {
        throw new BadRequestException({
          code: 'tenant_not_on_stripe',
          message:
            'El tenant no paga el plan por Stripe; no hay suscripción donde añadir el add-on.',
        });
      }
      // Stripe cobraría el precio del catálogo: si a este tenant se le congeló
      // otro precio, el cambio le cobraría distinto de lo acordado.
      if (
        Math.round(num(row.priceMonthly) * 100) !== Math.round(num(row.addon.priceMonthly) * 100)
      ) {
        throw new BadRequestException({
          code: 'addon_price_differs',
          message: `Este tenant paga ${num(row.priceMonthly).toFixed(2)} € por el extra y la tarifa es ${num(row.addon.priceMonthly).toFixed(2)} €: Stripe cobraría la tarifa. Déjalo en cobro manual o pon el precio de tarifa.`,
        });
      }
      // El Price de un extra es mensual: en una suscripción anual Stripe lo
      // rechaza (o lo cobraría cada mes mientras la deuda lo cuenta en la anualidad).
      if (sub.billingCycle === 'yearly') {
        throw new BadRequestException({
          code: 'addon_yearly_subscription',
          message:
            'Paga el plan por años y el extra es mensual: déjalo en cobro manual o cóbralo a mano.',
        });
      }
      // Lo que debe a mano no se borra al pasarlo a Stripe (Stripe solo cobra
      // desde ahora): primero se cobra (decisión 9).
      const owed = (await this.addonDues(tenantId)).get(row.id)?.overdue;
      if (owed) {
        throw new ConflictException({
          code: 'addon_payment_due',
          message: `Debe ${eurText(owed.amount)} de este extra: cóbralo antes de pasarlo a Stripe.`,
          details: { amount: owed.amount, periods: owed.periods },
        });
      }
      let item: { id: string };
      try {
        const priceId = await this.ensureStripePrice(row.addon);
        item = await this.stripe.subscriptionItems.create({
          subscription: sub.stripeSubscriptionId,
          price: priceId,
          quantity: row.quantity,
          proration_behavior: 'create_prorations',
          metadata: { kind: 'addon', tenantAddonId: row.id, addonId: row.addonId },
        });
      } catch (err) {
        this.logger.warn(
          `No se pudo añadir el extra ${row.id} a la suscripción de Stripe: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        throw new BadGatewayException({
          code: 'stripe_item_create_failed',
          message: 'Stripe no ha aceptado el extra: sigue en cobro manual. Vuelve a intentarlo.',
        });
      }
      await this.admin.tenantSubscriptionAddon.update({
        where: { id: row.id },
        // Sale de la bandeja «Hoy»: lo cobra Stripe.
        data: { billingMode: 'stripe', stripeSubscriptionItemId: item.id, nextChargeAt: null },
      });
    } else {
      // Sin prorrateo: Stripe ya lo cobró con la cuota hasta el fin del periodo
      // y el siguiente cobro a mano es entonces. Con prorrateo Stripe abonaba
      // además los días que quedan (el resto del periodo salía gratis).
      if (row.stripeSubscriptionItemId) {
        await this.deleteStripeItem(row.stripeSubscriptionItemId, false);
      }
      const sub = await this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { currentPeriodEnd: true },
      });
      const nextChargeAt =
        sub && sub.currentPeriodEnd.getTime() > Date.now() ? sub.currentPeriodEnd : new Date();
      await this.admin.tenantSubscriptionAddon.update({
        where: { id: row.id },
        // Vuelve a la bandeja «Hoy».
        data: { billingMode: 'manual', stripeSubscriptionItemId: null, nextChargeAt },
      });
    }
    return this.billingSummary(tenantId);
  }

  /**
   * Asegura que el add-on del catálogo tiene un Price recurrente mensual en
   * Stripe; lo autocrea (Product + Price EUR/mes) la primera vez y persiste el
   * mapeo. Reutiliza el Price existente (precio congelado): editar el precio del
   * add-on genera un Price nuevo vía `syncStripePriceForAddon` en `updateAddon`.
   */
  private async ensureStripePrice(addon: {
    id: string;
    slug: string;
    name: string;
    priceMonthly: Prisma.Decimal;
    stripePriceId: string | null;
    stripeProductId: string | null;
  }): Promise<string> {
    if (addon.stripePriceId) return addon.stripePriceId;
    let productId = addon.stripeProductId;
    if (!productId) {
      const product = await this.stripe.products.create({
        name: addonPaymentDescription(addon.name),
        metadata: { addonId: addon.id, slug: addon.slug },
      });
      productId = product.id;
    }
    const price = await this.stripe.prices.create({
      product: productId,
      currency: 'eur',
      unit_amount: Math.round(num(addon.priceMonthly) * 100),
      recurring: { interval: 'month' },
      metadata: { addonId: addon.id },
    });
    await this.admin.subscriptionAddon.update({
      where: { id: addon.id },
      data: { stripeProductId: productId, stripePriceId: price.id },
    });
    return price.id;
  }

  /**
   * Tras editar el precio de un add-on ya mapeado a Stripe, crea un Price nuevo
   * (los Prices de Stripe son inmutables) y actualiza el mapeo. Los tenants ya en
   * modo Stripe conservan su item con el Price viejo (precio congelado); solo las
   * nuevas activaciones usarán el nuevo. Best-effort: no rompe la edición.
   */
  private async syncStripePriceForAddon(addonId: string): Promise<void> {
    if (!this.stripeGateway.isConfigured()) return;
    try {
      const addon = await this.admin.subscriptionAddon.findUnique({ where: { id: addonId } });
      if (!addon?.stripeProductId) return;
      const price = await this.stripe.prices.create({
        product: addon.stripeProductId,
        currency: 'eur',
        unit_amount: Math.round(num(addon.priceMonthly) * 100),
        recurring: { interval: 'month' },
        metadata: { addonId: addon.id },
      });
      await this.admin.subscriptionAddon.update({
        where: { id: addon.id },
        data: { stripePriceId: price.id },
      });
    } catch (err) {
      this.logger.warn(
        `No se pudo sincronizar el Price de Stripe del add-on ${addonId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // Sin el Price nuevo, las altas siguientes cobrarían el precio antiguo:
      // se olvida y se crea con el precio vigente la próxima vez que haga falta
      // (`ensureStripePrice`). Las facturas lo reconocen por su producto.
      await this.admin.subscriptionAddon
        .update({ where: { id: addonId }, data: { stripePriceId: null } })
        .catch(() => undefined);
    }
  }

  /**
   * Quita la línea del extra de la suscripción de Stripe. Si Stripe no la
   * confirma, lanza: quitar, suspender o volver a manual no siguen mientras
   * Stripe la siga cobrando. Una línea que ya no existe en Stripe vale.
   */
  private async deleteStripeItem(itemId: string, prorate = true): Promise<void> {
    if (!this.stripeGateway.isConfigured()) return;
    try {
      await this.stripe.subscriptionItems.del(itemId, {
        proration_behavior: prorate ? 'create_prorations' : 'none',
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'resource_missing') return;
      this.logger.warn(
        `No se pudo borrar el subscription item ${itemId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new BadGatewayException({
        code: 'stripe_item_delete_failed',
        message:
          'Stripe no ha confirmado que deje de cobrar este extra. Vuelve a intentarlo o quítalo en el panel de Stripe.',
      });
    }
  }

  /** Cambia la cantidad de la línea en Stripe; si Stripe no la acepta, lanza (502). */
  private async syncStripeItemQuantity(itemId: string, quantity: number): Promise<void> {
    if (!this.stripeGateway.isConfigured()) return;
    try {
      await this.stripe.subscriptionItems.update(itemId, {
        quantity,
        proration_behavior: 'create_prorations',
      });
    } catch (err) {
      this.logger.warn(
        `No se pudo actualizar la cantidad del subscription item ${itemId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw new BadGatewayException({
        code: 'stripe_item_update_failed',
        message:
          'Stripe no ha aceptado la cantidad nueva: no se ha cambiado nada. Vuelve a intentarlo.',
      });
    }
  }

  // ---- helpers ----

  /**
   * Sincroniza el override de una feature aportada por add-ons tras un cambio
   * (assign/remove/suspend/reactivate). Regla:
   * - Si ALGÚN add-on activo (no suspendido) del tenant aporta la feature →
   *   asegura el override activado (con `source='addon'` si lo crea o si era
   *   una prueba, una cortesía con fecha o un «desactivar» viejo; una cortesía
   *   sin fecha se respeta).
   * - Si NINGÚN add-on activo la aporta → retira SOLO el override de origen
   *   `addon` (respeta las cortesías `manual` del super admin y los overrides que
   *   DESACTIVAN una feature del plan).
   * Así dos add-ons con la misma feature no se pisan, y quitar un add-on no borra
   * una cortesía ni la feature si otro add-on la sostiene.
   */
  private async reconcileFeatureOverride(tenantId: string, feature: string | null): Promise<void> {
    if (!feature || !(TenantFeatures as readonly string[]).includes(feature)) return;
    const activeWithFeature = await this.admin.tenantSubscriptionAddon.count({
      where: { tenantId, suspendedAt: null, addon: { feature } },
    });
    if (activeWithFeature > 0) {
      const existing = await this.admin.tenantFeatureOverride.findUnique({
        where: { tenantId_feature: { tenantId, feature } },
        select: { source: true, expiresAt: true, enabled: true },
      });
      // Una prueba gratis, una cortesía con fecha o un override viejo que la
      // desactivaba pasan a ser el extra contratado (sin caducidad): si no, al
      // caducar le quitaría la función que ya paga, o al quitar el extra el
      // override viejo se quedaba como cortesía. Una cortesía sin fecha se
      // respeta como está: retirarla no le quita la función que paga, porque
      // `setFeatures` repone la de los extras activos.
      const becomesAddon =
        existing?.source === 'trial' ||
        (existing?.source === 'manual' && (!!existing.expiresAt || !existing.enabled));
      await this.admin.tenantFeatureOverride.upsert({
        where: { tenantId_feature: { tenantId, feature } },
        create: { tenantId, feature, enabled: true, source: 'addon' },
        update: becomesAddon
          ? {
              enabled: true,
              source: 'addon',
              expiresAt: null,
              trialAddonId: null,
              expiryNotifiedAt: null,
            }
          : { enabled: true },
      });
    } else {
      await this.admin.tenantFeatureOverride.deleteMany({
        where: { tenantId, feature, source: 'addon' },
      });
    }
    // El dominio propio se pausa o se reactiva con la función.
    if (feature === 'custom_domain') await reconcileCustomDomainPause(this.admin, tenantId);
  }

  private validateFeature(feature: string | undefined): void {
    if (feature && feature !== '' && !(TenantFeatures as readonly string[]).includes(feature)) {
      throw new BadRequestException({ code: 'invalid_feature', message: 'Feature desconocida' });
    }
  }

  private async findAddon(id: string) {
    const addon = await this.admin.subscriptionAddon.findUnique({ where: { id } });
    if (!addon)
      throw new NotFoundException({ code: 'addon_not_found', message: 'Add-on no encontrado' });
    return addon;
  }

  private toCatalogDto(r: {
    id: string;
    slug: string;
    name: string;
    description: string | null;
    priceMonthly: Prisma.Decimal;
    feature: string | null;
    grantsUnits: number | null;
    grantsFacilities: number | null;
    grantsUsers: number | null;
    grantsAiQueries: number | null;
    stripePriceId: string | null;
    priceTiers?: Prisma.JsonValue;
    planSlugs?: string[];
    maxQuantity?: number | null;
    isSystem?: boolean;
    isActive: boolean;
  }): SaasAddonDto {
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      description: r.description,
      priceMonthly: num(r.priceMonthly),
      feature: r.feature,
      grantsUnits: r.grantsUnits,
      grantsFacilities: r.grantsFacilities,
      grantsUsers: r.grantsUsers,
      grantsAiQueries: r.grantsAiQueries,
      planSlugs: r.planSlugs ?? [],
      maxQuantity: r.maxQuantity ?? null,
      isSystem: r.isSystem ?? false,
      isActive: r.isActive,
      stripePriceId: r.stripePriceId,
      priceTiers: parseAddonPriceTiers(r.priceTiers ?? null),
      tenantCount: 0,
    };
  }

  private toTenantAddonDto(r: {
    id: string;
    addonId: string;
    priceMonthly: Prisma.Decimal;
    quantity: number;
    notes: string | null;
    suspendedAt: Date | null;
    billingMode: string;
    nextChargeAt?: Date | null;
    cancelledAt?: Date | null;
    addon: { name: string; slug: string; feature: string | null; isSystem?: boolean };
  }): TenantAddonDto {
    const price = num(r.priceMonthly);
    return {
      id: r.id,
      addonId: r.addonId,
      name: r.addon.name,
      slug: r.addon.slug,
      priceMonthly: price,
      quantity: r.quantity,
      lineTotal: round2(price * r.quantity),
      feature: r.addon.feature,
      notes: r.notes,
      suspended: r.suspendedAt !== null,
      billingMode: r.billingMode === 'stripe' ? 'stripe' : 'manual',
      isSystem: r.addon.isSystem ?? false,
      nextChargeAt: r.nextChargeAt?.toISOString() ?? null,
      cancelled: !!r.cancelledAt,
    };
  }
}
