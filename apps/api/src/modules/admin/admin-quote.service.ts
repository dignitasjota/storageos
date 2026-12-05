import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  addonUnitPrice,
  chargeAmount,
  chargeCycleFor,
  computeSubscriptionCharge,
  couponDurationMonths,
  EXTRA_UNITS_ADDON_SLUG,
  expandIncludedFeatures,
  extraUnitsFor,
  SEPA_ADDON_SLUG,
  sepaMandateTier,
  sepaTierGroupFor,
  sepaTiersNote,
  sepaTierSummary,
  isBotUserAgent,
  parseAddonPriceTiers,
  planSupportsYearly,
  platformLeadName,
  quoteOfferInvalidLabel,
  resolvePlanFeatures,
  SALES_CODE_PARAM,
  type QuoteOfferSnapshot,
  type TenantFeature,
} from '@storageos/shared';

import { formatEur } from '../../common/format';
import { offerKey, signOffer, verifyOffer } from '../../common/sales/offer-token';
import { billableUnits } from '../billing-saas/billable-units';
import { PlatformCouponsService } from '../billing-saas/platform-coupons.service';
import { couponEndsAt, couponMonthsLeftAt } from '../billing-saas/platform-due';
import { platformPricing } from '../billing-saas/platform-pricing';
import { refreshOfferValidity } from '../billing-saas/quote-offers/quote-offer-validity';
import { SepaMandateTiersService } from '../billing-saas/sepa-mandate-tiers.service';
import { PrismaAdminService } from '../database/prisma-admin.service';

import { AdminTenantFollowupsService } from './admin-tenant-followups.service';
import { AdminTenantInteractionsService } from './admin-tenant-interactions.service';
import { SuperAdminAuditService } from './super-admin-audit.service';
import { TenantLifecycleEmailsService } from './tenant-lifecycle-emails.service';

import type { Env } from '../../config/env.schema';
import type { Prisma } from '@storageos/database';
import type {
  AdminQuoteDto,
  AdminQuoteStartDto,
  AdminQuoteInput,
  PlatformQuoteOfferDto,
  PlatformQuoteOffersDto,
  QuoteOfferStatus,
  SendAdminQuoteInput,
} from '@storageos/shared';

const round2 = (n: number) => Math.round(n * 100) / 100;

const OFFER_INCLUDE = {
  tenant: { select: { name: true } },
  plan: { select: { name: true, slug: true, isPublic: true } },
  lead: {
    select: {
      email: true,
      companyName: true,
      contactName: true,
      salesRep: { select: { salesCode: true, isActive: true } },
    },
  },
} satisfies Prisma.PlatformQuoteOfferInclude;
const DAY = 86_400_000;
/** Lo que vale una propuesta desde que se envía. */
export const QUOTE_OFFER_VALID_DAYS = 15;

/** Remitente de la propuesta: el comercial que la envía. */
export interface QuoteOfferSender {
  fromName: string;
  replyTo: { email: string; name?: string };
  signature?: string;
}

/**
 * Simulador de cuota: plan + extras + ciclo (mensual o anual) + cupón, con el
 * IVA según cómo vayan los precios de la plataforma; y envío al tenant como
 * propuesta (correo, conversación, seguimiento).
 */
@Injectable()
export class AdminQuoteService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly coupons: PlatformCouponsService,
    private readonly lifecycle: TenantLifecycleEmailsService,
    private readonly interactions: AdminTenantInteractionsService,
    private readonly followups: AdminTenantFollowupsService,
    private readonly audit: SuperAdminAuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly sepaTiers: SepaMandateTiersService,
  ) {}

  async quote(input: AdminQuoteInput, tenantId: string | null = null): Promise<AdminQuoteDto> {
    return (await this.compute(input, tenantId)).quote;
  }

  /**
   * El cálculo del simulador y de las propuestas: el cálculo único de shared
   * (`computeSubscriptionCharge`), el mismo de la deuda, la remesa, el TPV y el
   * pago a mano. Con un tenant, usa lo suyo: sus trasteros, el precio congelado
   * de su plan y de sus extras, y el cupón que ya tiene asignado si la propuesta
   * no trae otro (lo conserva al aceptarla).
   */
  private async compute(
    input: AdminQuoteInput,
    tenantId: string | null,
  ): Promise<{
    quote: AdminQuoteDto;
    snapshot: QuoteOfferSnapshot;
    couponValidUntil: Date | null;
  }> {
    const plan = await this.admin.subscriptionPlan.findUnique({ where: { id: input.planId } });
    if (!plan)
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    const sub = tenantId
      ? await this.admin.tenantSubscription.findUnique({
          where: { tenantId },
          select: {
            planId: true,
            planPriceMonthly: true,
            planPriceYearly: true,
            billingCycle: true,
            billingMode: true,
            currentPeriodEnd: true,
            couponId: true,
            couponMonths: true,
            couponStartsAt: true,
            coupon: { select: { code: true } },
            plan: { select: { priceYearly: true, includedUnits: true } },
            sepaTiersSince: true,
            sepaTierBands: true,
            tenant: { select: { billingExempt: true } },
          },
        })
      : null;
    const isCurrentPlan = !!sub && sub.planId === plan.id;
    // Un plan desactivado o el gratuito no se proponen (salvo el suyo, que ya tiene).
    const free = Number(plan.priceMonthly) <= 0 && plan.includedUnits == null;
    if ((!plan.isActive || free) && !isCurrentPlan) {
      throw new BadRequestException({
        code: 'plan_not_available',
        message: free
          ? 'El plan gratuito ya no se contrata.'
          : `El plan ${plan.name} está desactivado: no se puede proponer.`,
      });
    }
    const planMonthly = Number((isCurrentPlan ? sub.planPriceMonthly : null) ?? plan.priceMonthly);
    const planYearly = Number(
      (isCurrentPlan ? sub.planPriceYearly : null) ?? plan.priceYearly ?? 0,
    );
    const planInput = {
      name: plan.name,
      priceMonthly: planMonthly,
      priceYearly: planYearly,
      includedUnits: plan.includedUnits,
    };
    if (input.cycle === 'yearly' && !planSupportsYearly(planInput)) {
      throw new BadRequestException({
        code: 'yearly_not_available',
        message:
          plan.includedUnits != null
            ? 'Este plan se paga por trastero cada mes: no tiene pago anual.'
            : `El plan ${plan.name} no tiene precio anual: solo se paga cada mes.`,
      });
    }

    // Extras del tenant: su precio congelado, también de los que ya no están en
    // el catálogo (los sigue pagando).
    const owned = tenantId
      ? await this.admin.tenantSubscriptionAddon.findMany({
          where: { tenantId, suspendedAt: null },
          select: {
            addonId: true,
            quantity: true,
            priceMonthly: true,
            addon: { select: { slug: true, isSystem: true } },
          },
        })
      : [];
    const ownedById = new Map(owned.map((o) => [o.addonId, o]));
    const ids = [...new Set(input.addons.map((a) => a.addonId))];
    const addons = ids.length
      ? await this.admin.subscriptionAddon.findMany({ where: { id: { in: ids }, isSystem: false } })
      : [];
    if (addons.length !== ids.length) {
      throw new NotFoundException({ code: 'addon_not_found', message: 'Extra no encontrado' });
    }
    const planFeatures = resolvePlanFeatures(plan);
    const includedAddonIds: string[] = [];
    const chargedAddons: QuoteOfferSnapshot['addons'] = [];
    const includedLines: AdminQuoteDto['lines'] = [];
    let grants = { units: 0, facilities: 0, users: 0 };
    for (const a of input.addons) {
      const addon = addons.find((x) => x.id === a.addonId)!;
      const mine = ownedById.get(addon.id);
      if (!addon.isActive && !mine) {
        throw new BadRequestException({
          code: 'addon_not_available',
          message: `«${addon.name}» está desactivado en el catálogo: no se puede proponer.`,
        });
      }
      if (addon.planSlugs.length > 0 && !addon.planSlugs.includes(plan.slug)) {
        throw new BadRequestException({
          code: 'addon_not_for_plan',
          message: `«${addon.name}» no está disponible en el plan ${plan.name}.`,
        });
      }
      if (addon.maxQuantity != null && a.quantity > addon.maxQuantity) {
        throw new BadRequestException({
          code: 'addon_max_quantity',
          message: `«${addon.name}»: como mucho ${addon.maxQuantity}.`,
        });
      }
      // Lo que el plan ya incluye no se cobra (al aceptarla, tampoco se contrata).
      if (addon.feature && planFeatures.includes(addon.feature as TenantFeature)) {
        includedAddonIds.push(addon.id);
        includedLines.push({
          label: `${addon.name} (incluido en el plan)`,
          amount: 0,
          kind: 'included',
        });
        continue;
      }
      // El suyo, con la misma cantidad: su precio congelado. Si no, el del tramo.
      const unitPrice =
        mine && mine.quantity === a.quantity
          ? Number(mine.priceMonthly)
          : addonUnitPrice(
              Number(addon.priceMonthly),
              parseAddonPriceTiers(addon.priceTiers),
              a.quantity,
            );
      chargedAddons.push({ addonId: addon.id, name: addon.name, quantity: a.quantity, unitPrice });
      grants = {
        units: grants.units + (addon.grantsUnits ?? 0) * a.quantity,
        facilities: grants.facilities + (addon.grantsFacilities ?? 0) * a.quantity,
        users: grants.users + (addon.grantsUsers ?? 0) * a.quantity,
      };
    }

    // Plan por trastero: los que pasan de los incluidos, a su precio (el
    // congelado de su fila de «Trasteros de más» si ya la tiene).
    const tenantUnits = tenantId ? await billableUnits(this.admin, tenantId) : null;
    const units = plan.includedUnits != null ? (input.units ?? tenantUnits ?? 0) : null;
    let extraUnits: QuoteOfferSnapshot['extraUnits'] = null;
    if (plan.includedUnits != null && units != null) {
      const extra = extraUnitsFor(units, plan.includedUnits);
      if (extra > 0) {
        const ownedUnits = owned.find((o) => o.addon.slug === EXTRA_UNITS_ADDON_SLUG);
        const catalog = ownedUnits
          ? null
          : await this.admin.subscriptionAddon.findUnique({
              where: { slug: EXTRA_UNITS_ADDON_SLUG },
              select: { priceMonthly: true },
            });
        const unitPrice = Number(ownedUnits?.priceMonthly ?? catalog?.priceMonthly ?? 0);
        if (unitPrice > 0) extraUnits = { quantity: extra, unitPrice };
      }
    }
    // Límites del plan (con lo que añaden los extras de capacidad).
    const checkUnits = units ?? tenantUnits;
    if (plan.maxUnits != null && checkUnits != null && checkUnits > plan.maxUnits + grants.units) {
      throw new BadRequestException({
        code: 'plan_limits_exceeded',
        message: `El plan ${plan.name} admite hasta ${(plan.maxUnits + grants.units).toLocaleString('es-ES')} trasteros${
          units != null && input.units != null ? '' : ' y el cliente tiene más'
        }.`,
      });
    }
    const warnings: string[] = [];
    if (tenantId) {
      const [facilities, users, invites] = await Promise.all([
        this.admin.facility.count({ where: { tenantId, deletedAt: null } }),
        this.admin.user.count({ where: { tenantId, isActive: true } }),
        this.admin.invitation.count({
          where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        }),
      ]);
      if (plan.maxFacilities != null && facilities > plan.maxFacilities + grants.facilities) {
        warnings.push(
          `Tiene ${facilities} locales y el plan admite ${plan.maxFacilities + grants.facilities}: tendrá que contratar locales extra o no podrá pasar a este plan.`,
        );
      }
      if (plan.maxUsers != null && users + invites > plan.maxUsers + grants.users) {
        warnings.push(
          `Tiene ${users + invites} usuarios (con invitaciones) y el plan admite ${plan.maxUsers + grants.users}.`,
        );
      }
    }

    // Cupón: el escrito o, sin ninguno, el que ya tiene asignado (lo conserva).
    let couponError: string | null = null;
    let coupon: QuoteOfferSnapshot['coupon'] = null;
    let monthsLeft: number | null = null;
    let couponValidUntil: Date | null = null;
    let couponAssigned = false;
    const code = input.couponCode?.trim() || (sub?.coupon ? sub.coupon.code : '');
    if (code) {
      try {
        const row = await this.coupons.resolveRedeemable(code, { tenantId, planId: plan.id });
        couponAssigned = !!sub && sub.couponId === row.id;
        couponValidUntil = couponAssigned ? null : row.validUntil;
        const months =
          couponAssigned && sub
            ? couponMonthsLeftAt(
                sub.currentPeriodEnd,
                couponEndsAt(
                  { months: sub.couponMonths, startsAt: sub.couponStartsAt },
                  sub.currentPeriodEnd,
                ),
              )
            : couponDurationMonths(row);
        monthsLeft = months;
        coupon = {
          code: row.code,
          discountType: row.discountType === 'fixed' ? 'fixed' : 'percentage',
          discountValue: Number(row.discountValue),
          months,
        };
      } catch (err) {
        // El asignado que ya no vale para este plan simplemente no se aplica.
        if (input.couponCode?.trim()) {
          couponError =
            err instanceof HttpException
              ? ((err.getResponse() as { message?: string }).message ?? 'Cupón no válido')
              : 'Cupón no válido';
        }
      }
    }

    // Domiciliación SEPA por tramos de clientes domiciliados: con el plan que la
    // incluye o con el extra elegido. Los de un tenant que aún no lleva los
    // tramos y sigue en su plan no los pagan (precio congelado, decisión 6).
    let sepaMandates: AdminQuoteDto['sepaMandates'] = null;
    const sepaGroup = expandIncludedFeatures(planFeatures).includes('sepa')
      ? sepaTierGroupFor(['sepa'])
      : chargedAddons.some((a) => addons.find((x) => x.id === a.addonId)?.slug === SEPA_ADDON_SLUG)
        ? sepaTierGroupFor([])
        : null;
    if (sepaGroup) {
      const cat = await this.sepaTiers.catalog();
      const count =
        input.sepaMandates ?? (tenantId ? await this.sepaTiers.countMandates(tenantId) : 0);
      const tier = sepaMandateTier(count, cat.bands, sepaGroup);
      const applies =
        !sub?.tenant.billingExempt && (!sub || !isCurrentPlan || sub.sepaTiersSince != null);
      const sepaPrice =
        chargedAddons.find((a) => addons.find((x) => x.id === a.addonId)?.slug === SEPA_ADDON_SLUG)
          ?.unitPrice ?? cat.sepaPrice;
      sepaMandates = {
        count,
        amount: applies ? tier.amount : 0,
        summary: sepaTierSummary(tier),
        note: sepaTiersNote({ group: sepaGroup, bands: cat.bands, sepaPrice }),
      };
    }
    const pricing = await platformPricing(this.admin);
    const chargeInput = {
      plan: planInput,
      cycle: input.cycle,
      extraUnits,
      addons: [
        ...chargedAddons.map((a) => ({
          id: a.addonId,
          name: a.name,
          quantity: a.quantity,
          unitPrice: a.unitPrice,
        })),
        ...(sepaMandates && sepaMandates.amount > 0
          ? [
              {
                id: 'sepa-mandates',
                name: `Domiciliaciones adicionales (${sepaMandates.count} clientes)`,
                quantity: 1,
                unitPrice: sepaMandates.amount,
              },
            ]
          : []),
      ],
      pricing,
    };
    const charge = computeSubscriptionCharge({
      ...chargeInput,
      coupon: coupon ? { ...coupon, monthsLeft } : null,
    });
    const discounted = charge.discount > 0;
    const totalAfterCoupon =
      discounted && monthsLeft != null
        ? computeSubscriptionCharge({ ...chargeInput, coupon: null }).total
        : null;
    const months = charge.periodMonths;
    const lines: AdminQuoteDto['lines'] = [
      ...charge.lines.map((l) => ({
        label:
          l.kind === 'extra_units' && extraUnits
            ? `Trasteros de más (${extraUnits.quantity} × ${extraUnits.unitPrice.toLocaleString('es-ES')} €)${
                charge.cycle === 'yearly' ? ' (12 meses)' : ''
              }`
            : l.label,
        amount: l.amount,
        kind: l.kind as 'plan' | 'extra_units' | 'addon',
      })),
      ...includedLines,
    ];
    const yearlySaving =
      charge.cycle === 'yearly'
        ? Math.max(
            0,
            round2(chargeAmount(planMonthly * 12, pricing) - chargeAmount(planYearly, pricing)),
          )
        : null;
    const quote: AdminQuoteDto = {
      cycle: charge.cycle,
      lines,
      subtotal: charge.gross,
      couponCode: discounted && coupon ? coupon.code : null,
      discount: charge.discount,
      couponError,
      base: charge.base,
      vat: charge.vat,
      total: charge.total,
      pricesIncludeVat: pricing.includeVat,
      taxRate: pricing.taxRate,
      monthlyEquivalent: round2(charge.total / months),
      yearlySaving,
      includedAddonIds,
      couponMonths: discounted ? monthsLeft : null,
      totalAfterCoupon,
      couponAssigned: discounted && couponAssigned,
      units,
      sepaMandates,
      warnings,
    };
    const ownedAddons = owned
      .filter((o) => !o.addon.isSystem)
      .map((o) => ({ addonId: o.addonId, quantity: o.quantity }));
    const snapshot: QuoteOfferSnapshot = {
      version: 1,
      planId: plan.id,
      planName: plan.name,
      cycle: charge.cycle,
      planPriceMonthly: planMonthly,
      planPriceYearly: planYearly > 0 ? planYearly : null,
      extraUnits,
      addons: chargedAddons,
      includedAddonIds,
      sepaMandates: sepaMandates
        ? { count: sepaMandates.count, amount: sepaMandates.amount }
        : null,
      coupon: discounted ? coupon : null,
      lines: quote.lines.map((l) => ({ label: l.label, amount: l.amount })),
      discount: quote.discount,
      total: quote.total,
      totalAfterCoupon,
      from: sub
        ? {
            planId: sub.planId,
            cycle: chargeCycleFor(
              {
                priceYearly: Number(sub.planPriceYearly ?? sub.plan.priceYearly ?? 0),
                includedUnits: sub.plan.includedUnits,
              },
              sub.billingMode === 'sepa' || sub.billingMode === 'redsys'
                ? 'monthly'
                : sub.billingCycle,
            ),
            couponCode: sub.coupon?.code ?? null,
            addons: ownedAddons,
          }
        : null,
      // El catálogo de hoy: si cambia mientras está abierta, se avisa a quien la envió.
      catalog: {
        planPriceMonthly: Number(plan.priceMonthly),
        planPriceYearly: plan.priceYearly != null ? Number(plan.priceYearly) : null,
        planPublic: plan.isPublic,
        addons: addons.map((a) => ({
          addonId: a.id,
          name: a.name,
          price: Number(a.priceMonthly),
        })),
      },
    };
    return { quote, snapshot, couponValidUntil };
  }

  /** Lo que tiene hoy el tenant, para arrancar el simulador con su cuota real. */
  async quoteStart(tenantId: string): Promise<AdminQuoteStartDto> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: {
        name: true,
        subscription: {
          select: {
            planId: true,
            billingCycle: true,
            billingMode: true,
            planPriceYearly: true,
            plan: { select: { priceYearly: true, includedUnits: true } },
            coupon: { select: { code: true } },
          },
        },
        subscriptionAddons: {
          where: { suspendedAt: null, addon: { isSystem: false } },
          select: {
            addonId: true,
            quantity: true,
            priceMonthly: true,
            addon: { select: { name: true, isActive: true } },
          },
        },
      },
    });
    if (!tenant) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const sub = tenant.subscription;
    return {
      tenantId,
      tenantName: tenant.name,
      planId: sub?.planId ?? null,
      cycle: sub
        ? chargeCycleFor(
            {
              priceYearly: Number(sub.planPriceYearly ?? sub.plan.priceYearly ?? 0),
              includedUnits: sub.plan.includedUnits,
            },
            sub.billingMode === 'sepa' || sub.billingMode === 'redsys'
              ? 'monthly'
              : sub.billingCycle,
          )
        : 'monthly',
      units: await billableUnits(this.admin, tenantId),
      addons: tenant.subscriptionAddons.map((a) => ({
        addonId: a.addonId,
        name: a.addon.name,
        quantity: a.quantity,
        unitPrice: Number(a.priceMonthly),
        inCatalog: a.addon.isActive,
      })),
      couponCode: sub?.coupon?.code ?? null,
      sepaMandates: await this.sepaTiers.countMandates(tenantId),
    };
  }

  /**
   * Propuestas enviadas (las 200 últimas) y la conversión de los últimos 90
   * días. Con `leadId`, las de ese lead (y las de su tenant si ya lo tiene).
   */
  async listOffers(
    f: { tenantId?: string | null; leadId?: string | null } = {},
  ): Promise<PlatformQuoteOffersDto> {
    const since = new Date(Date.now() - 90 * DAY);
    const where: Prisma.PlatformQuoteOfferWhereInput = f.leadId
      ? { OR: [{ leadId: f.leadId }, ...(f.tenantId ? [{ tenantId: f.tenantId }] : [])] }
      : f.tenantId
        ? { tenantId: f.tenantId }
        : {};
    await this.expireStale(where);
    // Las abiertas que ya no se pueden aceptar se marcan al momento (mejora 3).
    await refreshOfferValidity(this.admin, where);
    const [rows, recent] = await Promise.all([
      this.admin.platformQuoteOffer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: OFFER_INCLUDE,
      }),
      this.admin.platformQuoteOffer.groupBy({
        by: ['status'],
        where: { createdAt: { gte: since }, ...where },
        _count: { _all: true },
      }),
    ]);
    const names = await this.adminNames(rows);
    const count = (st: string) => recent.find((g) => g.status === st)?._count._all ?? 0;
    // Enviadas: todas menos las sustituidas por otra antes de contestar.
    const sent = count('sent') + count('accepted') + count('rejected') + count('expired');
    return {
      items: rows.map((r) => this.offerDto(r, names.get(r.superAdminId ?? '') ?? null)),
      stats: {
        sent,
        accepted: count('accepted'),
        rejected: count('rejected'),
        expired: count('expired'),
        conversionPct: sent > 0 ? Math.round((count('accepted') / sent) * 1000) / 10 : null,
      },
    };
  }

  /** Las enviadas que pasaron su fecha sin contestar pasan a «Caducada». */
  async expireStale(where: Prisma.PlatformQuoteOfferWhereInput = {}): Promise<number> {
    const now = new Date();
    const { count } = await this.admin.platformQuoteOffer.updateMany({
      where: { AND: [where, { status: 'sent', expiresAt: { lt: now } }] },
      data: { status: 'expired', resolvedAt: now },
    });
    return count;
  }

  private async adminNames(rows: { superAdminId: string | null }[]): Promise<Map<string, string>> {
    const adminIds = [...new Set(rows.map((r) => r.superAdminId).filter((x): x is string => !!x))];
    const admins = adminIds.length
      ? await this.admin.superAdmin.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, fullName: true },
        })
      : [];
    return new Map(admins.map((a) => [a.id, a.fullName]));
  }

  /**
   * Marcar a mano (el cliente la aceptó o la rechazó por otra vía), o volver a
   * «enviada». Una caducada o sustituida ya no se toca: se envía otra.
   */
  async setOfferStatus(
    id: string,
    status: Extract<QuoteOfferStatus, 'sent' | 'accepted' | 'rejected'>,
    superAdminId: string,
  ): Promise<PlatformQuoteOfferDto> {
    await this.expireStale({ id });
    const row = await this.admin.platformQuoteOffer.findUnique({ where: { id } });
    if (!row) {
      throw new NotFoundException({ code: 'offer_not_found', message: 'Propuesta no encontrada' });
    }
    if (row.status === 'expired' || row.status === 'superseded') {
      throw new ConflictException({
        code: 'offer_closed',
        message:
          row.status === 'expired'
            ? 'La propuesta ha caducado: envía otra si sigue interesado.'
            : 'La propuesta se sustituyó por otra posterior.',
      });
    }
    const updated = await this.admin.platformQuoteOffer.update({
      where: { id },
      data: { status, resolvedAt: status === 'sent' ? null : new Date() },
      include: OFFER_INCLUDE,
    });
    await this.audit.record({
      superAdminId,
      action: 'admin.tenant.quote_status_changed',
      targetType: row.tenantId ? 'tenant' : 'platform_lead',
      targetId: row.tenantId ?? row.leadId,
      targetTenantId: row.tenantId,
      changes: { offerId: id, from: row.status, status },
    });
    return this.offerDto(updated, null);
  }

  /** Enlace del correo: anota que la ha abierto y lleva a aceptarla. */
  trackedUrl(offerId: string): string {
    const key = offerKey(this.config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
    return `${this.config.get('API_BASE_URL', { infer: true })}/v1/public/offers/${offerId}/open?sig=${signOffer(key, offerId)}`;
  }

  /**
   * Abre una propuesta desde su correo: anota la apertura y devuelve a dónde
   * llevarle. Con la firma mal o una propuesta que ya no existe, a la web. Una
   * petición `HEAD` o de un robot (los filtros de correo abren los enlaces
   * solos) no cuenta como abierta. Una propuesta que ya no está abierta
   * (caducada, rechazada, sustituida o aceptada) lleva a Suscripción sin el
   * plan ni el cupón.
   */
  async openOffer(
    offerId: string,
    sig: string | undefined,
    ctx: { method?: string; userAgent?: string | undefined } = {},
  ): Promise<string> {
    const web = this.config.get('WEB_BASE_URL', { infer: true });
    const key = offerKey(this.config.get('MASTER_ENCRYPTION_KEY', { infer: true }));
    if (!/^[0-9a-f-]{36}$/i.test(offerId) || !verifyOffer(key, offerId, sig)) return web;
    await this.expireStale({ id: offerId });
    const row = await this.admin.platformQuoteOffer.findUnique({
      where: { id: offerId },
      include: OFFER_INCLUDE,
    });
    if (!row) return web;
    if (row.status !== 'sent') {
      return row.tenantId || !row.lead
        ? `${web}/settings/saas-billing`
        : this.registerUrl({ ...row.lead, planSlug: null });
    }
    const robot = ctx.method === 'HEAD' || isBotUserAgent(ctx.userAgent);
    if (!robot) {
      const now = new Date();
      // Cada apertura cuenta (veces y la última); la primera, además, la fecha.
      await this.admin.platformQuoteOffer.update({
        where: { id: offerId },
        data: { openCount: { increment: 1 }, lastOpenedAt: now },
      });
      await this.admin.platformQuoteOffer.updateMany({
        where: { id: offerId, openedAt: null },
        data: { openedAt: now },
      });
      // Aviso a quien lleva el lead (o a quien la envió), una vez por propuesta.
      const { count } = await this.admin.platformQuoteOffer.updateMany({
        where: { id: offerId, openNotifiedAt: null },
        data: { openNotifiedAt: now },
      });
      if (count > 0) await this.notifyOfferOpened(row);
    }
    return row.tenantId || !row.lead
      ? this.acceptUrl(row)
      : this.registerUrl({ ...row.lead, planSlug: row.plan.isPublic ? row.plan.slug : null });
  }

  private async notifyOfferOpened(row: {
    id: string;
    leadId: string | null;
    tenantId: string | null;
    superAdminId: string | null;
    tenant: { name: string } | null;
    lead: { email: string | null; companyName: string | null; contactName: string | null } | null;
  }): Promise<void> {
    const name = row.tenant?.name ?? (row.lead ? platformLeadName(row.lead) : 'Un cliente');
    const lead = row.leadId
      ? await this.admin.platformLead.findUnique({
          where: { id: row.leadId },
          select: { assignedToId: true },
        })
      : null;
    const recipientId = lead?.assignedToId ?? row.superAdminId;
    if (row.leadId) {
      await this.admin.platformLeadActivity
        .create({
          data: { leadId: row.leadId, type: 'system', content: 'Ha abierto la propuesta' },
        })
        .catch(() => undefined);
    }
    if (!recipientId) return;
    const recipient = await this.admin.superAdmin.findUnique({
      where: { id: recipientId },
      select: { role: true },
    });
    const link = row.leadId
      ? recipient?.role === 'sales'
        ? `/admin/sales/accounts/${row.leadId}`
        : `/admin/leads?lead=${row.leadId}`
      : row.tenantId
        ? `/admin/tenants/${row.tenantId}`
        : null;
    await this.admin.superAdminNotification
      .create({
        data: {
          type: 'sales.offer_opened',
          title:
            recipientId === row.superAdminId
              ? `${name} ha abierto tu propuesta`
              : `${name} ha abierto la propuesta`,
          body: 'Buen momento para llamarle.',
          link,
          recipientId,
        },
      })
      .catch(() => undefined);
  }

  private acceptUrl(r: {
    id: string;
    planId: string;
    cycle: string;
    couponCode: string | null;
  }): string {
    const params = new URLSearchParams({ offer: r.id, plan: r.planId, cycle: r.cycle });
    if (r.couponCode) params.set('coupon', r.couponCode);
    return `${this.config.get('WEB_BASE_URL', { infer: true })}/settings/saas-billing?${params.toString()}`;
  }

  /**
   * Registro con los datos del lead puestos y el plan propuesto (si es público:
   * la prueba empieza con él). La propuesta le espera en Suscripción. Si es de
   * un comercial, lleva su código: la cuenta será suya.
   */
  private registerUrl(lead: {
    email: string | null;
    companyName: string | null;
    contactName: string | null;
    salesRep?: { salesCode: string | null; isActive: boolean } | null;
    planSlug: string | null;
  }): string {
    const params = new URLSearchParams();
    if (lead.email) params.set('email', lead.email);
    if (lead.companyName) params.set('company', lead.companyName);
    if (lead.contactName) params.set('name', lead.contactName);
    if (lead.planSlug) params.set('plan', lead.planSlug);
    if (lead.salesRep?.isActive && lead.salesRep.salesCode) {
      params.set(SALES_CODE_PARAM, lead.salesRep.salesCode);
    }
    const qs = params.toString();
    return `${this.config.get('WEB_BASE_URL', { infer: true })}/register${qs ? `?${qs}` : ''}`;
  }

  /** Hasta cuándo vale: 15 días, o lo que le quede al cupón si caduca antes. */
  private offerExpiry(couponValidUntil: Date | null): Date {
    const limit = new Date(Date.now() + QUOTE_OFFER_VALID_DAYS * DAY);
    return couponValidUntil && couponValidUntil < limit ? couponValidUntil : limit;
  }

  /**
   * Crea la propuesta sin duplicarla (doble clic o dos envíos a la vez): con un
   * candado por destinatario, si hay una igual de hace menos de dos minutos,
   * 409 y no se crea otra.
   */
  private async createUnique(
    target: { tenantId: string } | { leadId: string },
    input: SendAdminQuoteInput,
    data: Omit<Prisma.PlatformQuoteOfferUncheckedCreateInput, 'tenantId' | 'leadId'>,
  ): Promise<{ id: string }> {
    const keyOf = 'tenantId' in target ? `quote:t:${target.tenantId}` : `quote:l:${target.leadId}`;
    const norm = (list: { addonId: string; quantity: number }[]) =>
      JSON.stringify(
        list
          .map((a) => ({ addonId: a.addonId, quantity: a.quantity }))
          .sort((x, y) => x.addonId.localeCompare(y.addonId)),
      );
    const addonsKey = norm(input.addons);
    const created = await this.admin.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${keyOf}::text))`;
      const recent = await tx.platformQuoteOffer.findMany({
        where: {
          ...target,
          planId: input.planId,
          cycle: data.cycle,
          couponCode: data.couponCode ?? null,
          status: 'sent',
          createdAt: { gte: new Date(Date.now() - 2 * 60_000) },
        },
        select: { id: true, addons: true },
      });
      const same = recent.some(
        (r) =>
          norm(
            Array.isArray(r.addons) ? (r.addons as { addonId: string; quantity: number }[]) : [],
          ) === addonsKey,
      );
      if (same) return null;
      return tx.platformQuoteOffer.create({ data: { ...data, ...target }, select: { id: true } });
    });
    if (!created) {
      throw new ConflictException({
        code: 'offer_already_sent',
        message: 'Esa misma propuesta se acaba de enviar: no se ha enviado otra vez.',
      });
    }
    return created;
  }

  /** Las abiertas anteriores del mismo destinatario quedan sustituidas por la nueva. */
  private async supersedeOthers(
    target: { tenantId: string } | { leadId: string },
    keepId: string,
  ): Promise<void> {
    await this.admin.platformQuoteOffer.updateMany({
      where: { ...target, status: 'sent', id: { not: keepId } },
      data: { status: 'superseded', resolvedAt: new Date() },
    });
  }

  /**
   * Guarda la propuesta a un lead que aún no tiene cuenta (al vincularse a su
   * tenant pasa a ser suya). El correo lo manda el servicio de leads.
   */
  async createLeadOffer(
    lead: { id: string; email: string; companyName: string | null; contactName: string | null },
    input: SendAdminQuoteInput,
    superAdminId: string,
  ): Promise<{
    quote: AdminQuoteDto;
    registerUrl: string;
    trackedUrl: string;
    offerId: string;
    expiresAt: Date;
  }> {
    const { quote, snapshot, couponValidUntil } = await this.compute(
      { ...input, tenantId: undefined },
      null,
    );
    if (quote.couponError) {
      throw new BadRequestException({ code: 'coupon_invalid', message: quote.couponError });
    }
    const expiresAt = this.offerExpiry(couponValidUntil);
    const offer = await this.createUnique({ leadId: lead.id }, input, {
      superAdminId,
      planId: input.planId,
      cycle: quote.cycle,
      addons: input.addons as unknown as Prisma.InputJsonValue,
      couponCode: quote.couponCode,
      total: quote.total,
      expiresAt,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    });
    const plan = await this.admin.subscriptionPlan.findUnique({
      where: { id: input.planId },
      select: { slug: true, isPublic: true },
    });
    const withRep = await this.admin.platformLead.findUnique({
      where: { id: lead.id },
      select: { salesRep: { select: { salesCode: true, isActive: true } } },
    });
    // El registro de acciones lo deja quien la envía, una vez enviado el correo.
    return {
      quote,
      registerUrl: this.registerUrl({
        ...lead,
        salesRep: withRep?.salesRep ?? null,
        planSlug: plan?.isPublic ? plan.slug : null,
      }),
      trackedUrl: this.trackedUrl(offer.id),
      offerId: offer.id,
      expiresAt,
    };
  }

  /** La propuesta del lead ya se envió por correo: las anteriores quedan sustituidas. */
  async leadOfferSent(leadId: string, offerId: string): Promise<void> {
    await this.supersedeOthers({ leadId }, offerId);
  }

  private offerDto(
    r: {
      id: string;
      tenantId: string | null;
      leadId: string | null;
      planId: string;
      cycle: string;
      addons: Prisma.JsonValue;
      couponCode: string | null;
      total: Prisma.Decimal;
      status: string;
      resolvedAt: Date | null;
      createdAt: Date;
      openedAt: Date | null;
      openCount: number;
      lastOpenedAt: Date | null;
      expiresAt: Date | null;
      snapshot: Prisma.JsonValue;
      invalidReason: string | null;
      reminderSentAt: Date | null;
      tenant: { name: string } | null;
      lead: {
        email: string | null;
        companyName: string | null;
        contactName: string | null;
        salesRep: { salesCode: string | null; isActive: boolean } | null;
      } | null;
      plan: { name: string; slug: string; isPublic: boolean };
    },
    superAdminName: string | null,
  ): PlatformQuoteOfferDto {
    const snap = r.snapshot as unknown as QuoteOfferSnapshot | null;
    const expired =
      r.status === 'expired' ||
      (r.status === 'sent' && !!r.expiresAt && r.expiresAt.getTime() < Date.now());
    return {
      id: r.id,
      tenantId: r.tenantId,
      tenantName: r.tenant?.name ?? null,
      leadId: r.leadId,
      leadName: r.lead ? platformLeadName(r.lead) : null,
      planId: r.planId,
      planName: r.plan.name,
      cycle: r.cycle === 'yearly' ? 'yearly' : 'monthly',
      addons: Array.isArray(r.addons) ? (r.addons as { addonId: string; quantity: number }[]) : [],
      couponCode: r.couponCode,
      total: Number(r.total),
      status: (expired ? 'expired' : r.status) as QuoteOfferStatus,
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      openedAt: r.openedAt?.toISOString() ?? null,
      openCount: r.openCount,
      lastOpenedAt: r.lastOpenedAt?.toISOString() ?? null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      expired,
      couponMonths: snap?.coupon?.months ?? null,
      superAdminName,
      acceptUrl:
        r.tenantId || !r.lead
          ? this.acceptUrl(r)
          : this.registerUrl({ ...r.lead, planSlug: r.plan.isPublic ? r.plan.slug : null }),
      invalidReason: r.status === 'sent' && !expired ? r.invalidReason : null,
      invalidLabel:
        r.status === 'sent' && !expired ? quoteOfferInvalidLabel(r.invalidReason) : null,
      reminderSentAt: r.reminderSentAt?.toISOString() ?? null,
    };
  }

  /** Propuestas de un filtro (las de un comercial, por ejemplo). */
  async listOffersWhere(
    where: Prisma.PlatformQuoteOfferWhereInput,
    take = 200,
  ): Promise<PlatformQuoteOfferDto[]> {
    await this.expireStale(where);
    await refreshOfferValidity(this.admin, where);
    const rows = await this.admin.platformQuoteOffer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take,
      include: OFFER_INCLUDE,
    });
    const names = await this.adminNames(rows);
    return rows.map((r) => this.offerDto(r, names.get(r.superAdminId ?? '') ?? null));
  }

  async send(
    tenantId: string,
    input: SendAdminQuoteInput,
    meta: { superAdminId: string; ipAddress?: string | null; userAgent?: string | null },
    sender?: QuoteOfferSender,
  ): Promise<{ recipients: number; quote: AdminQuoteDto; offerId: string }> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) {
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    }
    const { quote, snapshot, couponValidUntil } = await this.compute(input, tenantId);
    if (quote.couponError) {
      throw new BadRequestException({ code: 'coupon_invalid', message: quote.couponError });
    }
    // Sin nadie que la reciba, no se guarda (antes quedaba «enviada» sin correo).
    if ((await this.lifecycle.quoteRecipientCount(tenantId)) === 0) {
      throw new BadRequestException({
        code: 'no_recipients',
        message:
          'No tiene propietarios con el email verificado ni email de facturación: no se puede enviar.',
      });
    }
    const expiresAt = this.offerExpiry(couponValidUntil);
    const offer = await this.createUnique({ tenantId }, input, {
      superAdminId: meta.superAdminId,
      planId: input.planId,
      cycle: quote.cycle,
      addons: input.addons as unknown as Prisma.InputJsonValue,
      couponCode: quote.couponCode,
      total: quote.total,
      expiresAt,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    });
    let recipients: number;
    try {
      recipients = await this.lifecycle.sendQuoteOffer(tenantId, {
        tenantName: tenant.name,
        quote,
        message: input.message ?? null,
        acceptUrl: this.trackedUrl(offer.id),
        expiresAt,
        ...(sender ? { sender } : {}),
      });
    } catch (err) {
      // Si el correo no sale, la oferta no se queda a medias (nadie la ha recibido).
      await this.admin.platformQuoteOffer.deleteMany({ where: { id: offer.id } });
      throw err;
    }
    if (recipients === 0) {
      await this.admin.platformQuoteOffer.deleteMany({ where: { id: offer.id } });
      throw new BadRequestException({
        code: 'no_recipients',
        message: 'No se ha podido enviar la propuesta: el tenant no tiene a quién mandarla.',
      });
    }
    await this.supersedeOthers({ tenantId }, offer.id);
    const summary = `${quote.lines.map((l) => l.label).join(' + ')} → ${formatEur(quote.total)} ${
      quote.cycle === 'yearly' ? 'al año' : 'al mes'
    }`;
    await this.interactions.create({
      tenantId,
      superAdminId: meta.superAdminId,
      input: {
        type: 'email',
        content: `Propuesta de cuota: ${summary}.${input.message ? `\n\n${input.message}` : ''}`,
      },
    });
    if (input.followupDays > 0) {
      await this.followups.create({
        tenantId,
        superAdminId: meta.superAdminId,
        input: {
          title: 'Llamar por la propuesta de cuota',
          dueDate: new Date(Date.now() + input.followupDays * DAY).toLocaleDateString('sv-SE', {
            timeZone: 'Europe/Madrid',
          }),
        },
      });
    }
    await this.audit.record({
      superAdminId: meta.superAdminId,
      action: 'admin.tenant.quote_sent',
      targetType: 'tenant',
      targetId: tenantId,
      targetTenantId: tenantId,
      changes: { planId: input.planId, cycle: quote.cycle, total: quote.total },
      ipAddress: meta.ipAddress ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return { recipients, quote, offerId: offer.id };
  }
}
