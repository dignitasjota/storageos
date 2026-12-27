import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  EXTRA_UNITS_ADDON_SLUG,
  PLAN_FEATURES,
  expandIncludedFeatures,
  isRetiredFeature,
  isSeededPlanSlug,
  normalizePlanFeatures,
  resolvePlanFeatures,
} from '@storageos/shared';

import { currentMrrByTenant } from '../../common/saas-metrics';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { StripeGateway } from '../payments/stripe.gateway';

import { CatalogPriceHistoryService } from './catalog-price-history.service';
import { platformPricing } from './platform-pricing';
import { SaasAddonsService } from './saas-addons.service';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';

import type {
  PlanPricePreviewDto,
  PublicAddonCatalogDto,
  SubscriptionPlanDto,
  TenantFeature,
  UpsertSubscriptionPlanFormInput,
} from '@storageos/shared';

const round2 = (n: number) => Math.round(n * 100) / 100;
const eur = (n: number) =>
  n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2 });

type PlanUpdateInput = {
  [K in keyof UpsertSubscriptionPlanFormInput]?: UpsertSubscriptionPlanFormInput[K];
};

/**
 * Servicio CRUD de planes de suscripcion SaaS.
 *
 * `subscription_plans` es una tabla GLOBAL (sin tenant_id, sin RLS) — el
 * patron descrito en `schema.prisma`. Usamos `PrismaAdminService` para todas
 * las operaciones porque:
 *   - los endpoints publicos (landing /pricing) no tienen tenant context;
 *   - los endpoints admin (panel super admin) tampoco operan dentro de un
 *     tenant.
 */
/**
 * Planes de los que depende el código: el registro y «Ampliar prueba» usan
 * `starter`, las cuentas del plan gratuito pasan a `basic` y `free` es el de
 * quien aún no ha pasado. No se pueden desactivar.
 */
const REQUIRED_PLAN_SLUGS = new Set(['free', 'basic', 'starter']);

/** Cuentas que cuentan como «en el plan»: sin borrar y sin dar de baja. */
const LIVE_IN_PLAN = { tenant: { deletedAt: null, status: { not: 'cancelled' as const } } };

@Injectable()
export class SubscriptionPlansService {
  private readonly logger = new Logger(SubscriptionPlansService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly priceHistory: CatalogPriceHistoryService,
    private readonly addons: SaasAddonsService,
    private readonly sepaTiers: SepaMandateTiersService,
    private readonly stripeGateway: StripeGateway,
  ) {}

  /** Planes activos y públicos: la web y el autoservicio del tenant. */
  async list(): Promise<SubscriptionPlanDto[]> {
    const rows = await this.admin.subscriptionPlan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: [{ priceMonthly: 'asc' }],
    });
    const { includeVat } = await platformPricing(this.admin);
    const unitPrice = await this.extraUnitPrice();
    return rows.map((r) => ({
      ...this.toDto(r, unitPrice),
      pricesIncludeVat: includeVat,
      // Para el `lastmod` de /precios en el sitemap de trasteros.pro.
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  /**
   * Planes que ve un tenant en su suscripción: los públicos, el que tiene
   * (aunque sea oculto o ya no se ofrezca) y los de sus propuestas abiertas.
   */
  async listForTenant(tenantId: string): Promise<SubscriptionPlanDto[]> {
    const [sub, offers] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planId: true },
      }),
      this.admin.platformQuoteOffer.findMany({
        where: {
          tenantId,
          status: 'sent',
          OR: [{ expiresAt: null }, { expiresAt: { gte: new Date() } }],
        },
        select: { planId: true },
      }),
    ]);
    const extra = [sub?.planId, ...offers.map((o) => o.planId)].filter((id): id is string => !!id);
    const rows = await this.admin.subscriptionPlan.findMany({
      where: {
        OR: [
          { isActive: true, isPublic: true },
          ...(sub?.planId ? [{ id: sub.planId }] : []),
          ...(extra.length > 0 ? [{ id: { in: extra }, isActive: true }] : []),
        ],
      },
      orderBy: [{ priceMonthly: 'asc' }],
    });
    const { includeVat } = await platformPricing(this.admin);
    const unitPrice = await this.extraUnitPrice();
    return rows.map((r) => ({ ...this.toDto(r, unitPrice), pricesIncludeVat: includeVat }));
  }

  /**
   * Complementos que la web anuncia (`/precios`, «En qué plan está»): los
   * activos y vendibles, con su precio de hoy. Sin los internos de la
   * plataforma («Trasteros de más»). Público, como los planes.
   */
  async listPublicAddons(): Promise<PublicAddonCatalogDto> {
    const [rows, { includeVat }, sepaTiers] = await Promise.all([
      this.admin.subscriptionAddon.findMany({
        where: { isActive: true, isSystem: false },
        orderBy: [{ priceMonthly: 'asc' }, { name: 'asc' }],
      }),
      platformPricing(this.admin),
      // Domiciliación SEPA por tramos de clientes domiciliados (nota del asterisco).
      this.sepaTiers.catalogDto(),
    ]);
    return {
      pricesIncludeVat: includeVat,
      sepaTiers,
      addons: rows.map((r) => ({
        slug: r.slug,
        name: r.name,
        description: r.description ?? '',
        priceMonthly: Number(r.priceMonthly),
        feature: (r.feature as TenantFeature | null) ?? null,
        ...(r.planSlugs.length > 0 ? { planSlugs: [...r.planSlugs] } : {}),
        ...(r.maxQuantity != null ? { maxQuantity: r.maxQuantity } : {}),
        ...(r.grantsUsers != null ? { grantsUsers: r.grantsUsers } : {}),
        ...(r.grantsAiQueries != null ? { grantsAiQueries: r.grantsAiQueries } : {}),
        ...(r.grantsWhatsappReplies != null
          ? { grantsWhatsappReplies: r.grantsWhatsappReplies }
          : {}),
        ...(r.grantsWebChatReplies != null ? { grantsWebChatReplies: r.grantsWebChatReplies } : {}),
      })),
    };
  }

  /**
   * Lista TODOS los planes (incluye inactivos y ocultos) con sus tenants y MRR.
   * Solo admin. El MRR es el de Métricas (`currentMrrByTenant`, la cuota del
   * plan **sin IVA**, el anual entre 12 y con su descuento) y «pagan» son las
   * cuentas que aportan algo; «tenants», las que están en el plan sin darse de
   * baja (las mismas que impiden desactivarlo).
   */
  async listAll(): Promise<SubscriptionPlanDto[]> {
    const [rows, live, mrrByTenant] = await Promise.all([
      this.admin.subscriptionPlan.findMany({ orderBy: [{ priceMonthly: 'asc' }] }),
      // El número enlaza con la pestaña «Clientes» de Tenants: mismo criterio
      // (sin los suspendidos por un motivo que no es el impago, que salen en Bajas).
      this.admin.tenantSubscription.groupBy({
        by: ['planId'],
        where: {
          ...LIVE_IN_PLAN,
          NOT: {
            tenant: {
              status: 'suspended',
              AND: [{ churnReason: { not: null } }, { churnReason: { not: 'nonpayment' } }],
            },
          },
        },
        _count: { _all: true },
      }),
      currentMrrByTenant(this.admin),
    ]);
    const { includeVat } = await platformPricing(this.admin);
    const unitPrice = await this.extraUnitPrice();
    const liveBy = new Map(live.map((g) => [g.planId, g._count._all]));
    const payingBy = new Map<string, { count: number; mrr: number }>();
    for (const m of mrrByTenant.values()) {
      if (m.plan <= 0) continue;
      const entry = payingBy.get(m.planSlug) ?? { count: 0, mrr: 0 };
      entry.count += 1;
      entry.mrr += m.plan;
      payingBy.set(m.planSlug, entry);
    }
    return rows.map((r) => {
      const paying = payingBy.get(r.slug);
      return {
        ...this.toDto(r, unitPrice),
        pricesIncludeVat: includeVat,
        tenantCount: liveBy.get(r.id) ?? 0,
        payingTenants: paying?.count ?? 0,
        mrr: round2(paying?.mrr ?? 0),
      };
    });
  }

  /**
   * Qué pasa al cambiar el precio de un plan. El precio va congelado en cada
   * suscripción (como el de los extras): quien ya está en el plan sigue con el
   * suyo y el nuevo vale para las altas y los cambios de plan desde que se
   * guarda. Por eso el MRR no cambia; se dice a cuántas cuentas no les afecta,
   * separando las que pagan por meses de las que pagan por años.
   */
  async pricePreview(
    planId: string,
    newPrice: { monthly: number | null; yearly: number | null },
  ): Promise<PlanPricePreviewDto> {
    const plan = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!plan) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    const [tenants, mrrByTenant] = await Promise.all([
      this.admin.tenantSubscription.count({ where: { planId, ...LIVE_IN_PLAN } }),
      currentMrrByTenant(this.admin),
    ]);
    const payers = [...mrrByTenant.values()].filter((m) => m.planSlug === plan.slug && m.plan > 0);
    const stripeTenants = await this.admin.tenantSubscription.count({
      where: {
        tenantId: { in: payers.map((p) => p.tenantId) },
        stripeSubscriptionId: { not: null },
      },
    });
    const currentMrr = round2(payers.reduce((s, p) => s + p.plan, 0));
    return {
      planId,
      tenants,
      payingTenants: payers.length,
      monthlyPayers: payers.filter((p) => p.cycle === 'monthly').length,
      yearlyPayers: payers.filter((p) => p.cycle === 'yearly').length,
      stripeTenants,
      currentMrr,
      // Precio congelado por suscripción: el cambio no mueve el MRR de hoy.
      newMrr: currentMrr,
      delta: 0,
      newPriceMonthly: newPrice.monthly,
      newPriceYearly: newPrice.yearly,
    };
  }

  async getById(planId: string): Promise<SubscriptionPlanDto> {
    const row = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!row) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    return this.toDto(row, await this.extraUnitPrice());
  }

  /** Precio de cada trastero por encima de los incluidos (extra «Trasteros de más»). */
  private async extraUnitPrice(): Promise<number | null> {
    const addon = await this.admin.subscriptionAddon.findUnique({
      where: { slug: EXTRA_UNITS_ADDON_SLUG },
      select: { priceMonthly: true },
    });
    return addon ? Number(addon.priceMonthly) : null;
  }

  async create(
    input: UpsertSubscriptionPlanFormInput,
    superAdminId: string | null = null,
  ): Promise<SubscriptionPlanDto> {
    const clash = await this.admin.subscriptionPlan.findUnique({ where: { slug: input.slug } });
    if (clash) throw this.slugTaken();
    this.assertNoNewRetiredFeature(input.tenantFeatures ?? [], []);
    await this.assertCoherent({
      slug: input.slug,
      priceMonthly: input.priceMonthly,
      priceYearly: input.priceYearly,
      maxUnits: input.maxUnits ?? null,
      includedUnits: input.includedUnits ?? null,
      tenantFeatures: input.tenantFeatures ?? [],
    });
    await this.assertStripePrices(
      {
        priceMonthly: input.priceMonthly,
        priceYearly: input.priceYearly,
        stripePriceId: input.stripePriceId ?? null,
        stripePriceIdYearly: input.stripePriceIdYearly ?? null,
      },
      { monthly: true, yearly: true },
    );
    let row;
    try {
      row = await this.admin.subscriptionPlan.create({
        data: {
          slug: input.slug,
          name: input.name,
          description: input.description?.trim() || null,
          priceMonthly: input.priceMonthly,
          priceYearly: input.priceYearly,
          features: (input.features ?? {}) as Prisma.InputJsonValue,
          tenantFeatures: input.tenantFeatures ?? [],
          ...(input.stripePriceId !== undefined ? { stripePriceId: input.stripePriceId } : {}),
          ...(input.stripePriceIdYearly !== undefined
            ? { stripePriceIdYearly: input.stripePriceIdYearly }
            : {}),
          ...(input.maxUnits !== undefined ? { maxUnits: input.maxUnits } : {}),
          ...(input.maxFacilities !== undefined ? { maxFacilities: input.maxFacilities } : {}),
          ...(input.maxUsers !== undefined ? { maxUsers: input.maxUsers } : {}),
          ...(input.includedUnits !== undefined ? { includedUnits: input.includedUnits } : {}),
          isActive: input.isActive ?? true,
          isPublic: input.isPublic ?? true,
        },
      });
    } catch (err) {
      // Doble clic en «Guardar»: el segundo choca con el slug único.
      if (isUniqueViolation(err)) throw this.slugTaken();
      throw err;
    }
    await this.priceHistory.record({
      kind: 'plan',
      itemId: row.id,
      itemName: row.name,
      oldMonthly: null,
      newMonthly: Number(row.priceMonthly),
      oldYearly: null,
      newYearly: Number(row.priceYearly),
      superAdminId,
    });
    return this.toDto(row, await this.extraUnitPrice());
  }

  async update(
    planId: string,
    input: PlanUpdateInput,
    superAdminId: string | null = null,
  ): Promise<SubscriptionPlanDto> {
    const existing = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!existing) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    if (input.slug !== undefined && input.slug !== existing.slug) {
      if (isSeededPlanSlug(existing.slug)) {
        throw new BadRequestException({
          code: 'plan_slug_locked',
          message: 'El identificador de este plan lo usa la aplicación: no se puede cambiar.',
        });
      }
      const clash = await this.admin.subscriptionPlan.findUnique({ where: { slug: input.slug } });
      if (clash) throw this.slugTaken();
    }
    if (input.isActive === false && existing.isActive) await this.assertCanDeactivate(existing);
    if (input.tenantFeatures !== undefined) {
      this.assertNoNewRetiredFeature(
        input.tenantFeatures,
        normalizePlanFeatures(existing.tenantFeatures),
      );
    }
    const next = {
      slug: input.slug ?? existing.slug,
      priceMonthly: input.priceMonthly ?? Number(existing.priceMonthly),
      priceYearly: input.priceYearly ?? Number(existing.priceYearly),
      maxUnits: input.maxUnits !== undefined ? input.maxUnits : existing.maxUnits,
      includedUnits:
        input.includedUnits !== undefined ? input.includedUnits : existing.includedUnits,
      tenantFeatures: input.tenantFeatures ?? normalizePlanFeatures(existing.tenantFeatures),
    };
    await this.assertCoherent(next, existing);
    // Sin precio anual (o con cuota por trastero) no hay ciclo anual: al
    // quitárselo a un plan, sus cuentas anuales tienen que pasar antes a mensual.
    const dropsYearly =
      (next.priceYearly <= 0 && Number(existing.priceYearly) > 0) ||
      (next.includedUnits != null && existing.includedUnits == null);
    if (dropsYearly) await this.assertNoYearlyAccounts(existing.id);
    // Solo se comprueba el Price que cambia (o cuyo precio cambia): un Price
    // antiguo descuadrado no bloquea editar otra cosa del plan.
    await this.assertStripePrices(
      {
        priceMonthly: next.priceMonthly,
        priceYearly: next.priceYearly,
        stripePriceId:
          input.stripePriceId !== undefined ? input.stripePriceId : existing.stripePriceId,
        stripePriceIdYearly:
          input.stripePriceIdYearly !== undefined
            ? input.stripePriceIdYearly
            : existing.stripePriceIdYearly,
      },
      {
        monthly:
          (input.stripePriceId !== undefined && input.stripePriceId !== existing.stripePriceId) ||
          next.priceMonthly !== Number(existing.priceMonthly),
        yearly:
          (input.stripePriceIdYearly !== undefined &&
            input.stripePriceIdYearly !== existing.stripePriceIdYearly) ||
          next.priceYearly !== Number(existing.priceYearly),
      },
    );
    let row;
    try {
      row = await this.admin.subscriptionPlan.update({
        where: { id: planId },
        data: {
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined
            ? { description: input.description?.trim() || null }
            : {}),
          ...(input.priceMonthly !== undefined ? { priceMonthly: input.priceMonthly } : {}),
          ...(input.priceYearly !== undefined ? { priceYearly: input.priceYearly } : {}),
          ...(input.features !== undefined
            ? { features: input.features as Prisma.InputJsonValue }
            : {}),
          ...(input.tenantFeatures !== undefined ? { tenantFeatures: input.tenantFeatures } : {}),
          ...(input.stripePriceId !== undefined ? { stripePriceId: input.stripePriceId } : {}),
          ...(input.stripePriceIdYearly !== undefined
            ? { stripePriceIdYearly: input.stripePriceIdYearly }
            : {}),
          ...(input.maxUnits !== undefined ? { maxUnits: input.maxUnits } : {}),
          ...(input.maxFacilities !== undefined ? { maxFacilities: input.maxFacilities } : {}),
          ...(input.maxUsers !== undefined ? { maxUsers: input.maxUsers } : {}),
          ...(input.includedUnits !== undefined ? { includedUnits: input.includedUnits } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.isPublic !== undefined ? { isPublic: input.isPublic } : {}),
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw this.slugTaken();
      throw err;
    }
    const priceChanged =
      Number(existing.priceMonthly) !== Number(row.priceMonthly) ||
      Number(existing.priceYearly) !== Number(row.priceYearly);
    if (priceChanged) {
      await this.priceHistory.record({
        kind: 'plan',
        itemId: row.id,
        itemName: row.name,
        oldMonthly: Number(existing.priceMonthly),
        newMonthly: Number(row.priceMonthly),
        oldYearly: Number(existing.priceYearly),
        newYearly: Number(row.priceYearly),
        superAdminId,
      });
    }
    if (input.tenantFeatures !== undefined) {
      await this.dropAddonsNowIncluded(
        row,
        resolvePlanFeatures(existing),
        resolvePlanFeatures(row),
      );
    }
    return this.toDto(row, await this.extraUnitPrice());
  }

  /**
   * «Restaurar valores de serie»: vuelve a poner en un plan de serie las
   * funciones del código (lo de precio y límites se queda como está). Como
   * cualquier edición, da de baja los extras que el plan pasa a incluir.
   */
  async restoreDefaults(
    planId: string,
    superAdminId: string | null = null,
  ): Promise<SubscriptionPlanDto> {
    const existing = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!existing) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    if (!isSeededPlanSlug(existing.slug)) {
      throw new BadRequestException({
        code: 'plan_not_seeded',
        message: 'Este plan se creó en el panel: no tiene valores de serie.',
      });
    }
    const code = [...(PLAN_FEATURES[existing.slug] ?? [])];
    const dto = await this.update(planId, { tenantFeatures: code }, superAdminId);
    await this.admin.subscriptionPlan.update({
      where: { id: planId },
      data: { seededFeatures: code },
    });
    return dto;
  }

  /**
   * Al añadir funciones a un plan, las cuentas que las pagaban aparte como
   * extra dejan de hacerlo: se da de baja el extra (sin cobro doble; con
   * Stripe, con el abono de lo que quedaba del periodo) y se les avisa.
   */
  private async dropAddonsNowIncluded(
    plan: { id: string; name: string },
    before: TenantFeature[],
    after: TenantFeature[],
  ): Promise<void> {
    const had = new Set(expandIncludedFeatures(before));
    const added = expandIncludedFeatures(after).filter((f) => !had.has(f));
    if (added.length === 0) return;
    const rows = await this.admin.tenantSubscriptionAddon.findMany({
      where: {
        addon: { isSystem: false, feature: { in: added } },
        tenant: { deletedAt: null, subscription: { planId: plan.id } },
      },
      include: { addon: { select: { name: true } } },
    });
    const byTenant = new Map<string, string[]>();
    for (const r of rows) {
      try {
        await this.addons.remove(r.tenantId, r.id);
        byTenant.set(r.tenantId, [...(byTenant.get(r.tenantId) ?? []), r.addon.name]);
      } catch (err) {
        // Uno que no se pueda quitar (p. ej. Stripe caído) no frena al resto:
        // queda contratado y se ve en su ficha.
        this.logger.warn(
          `[planes] no se pudo dar de baja el extra ${r.id} de ${r.tenantId}: ${String(err)}`,
        );
      }
    }
    for (const [tenantId, names] of byTenant) {
      await this.admin.notification
        .create({
          data: {
            tenantId,
            type: 'billing.addons_removed',
            title:
              names.length === 1
                ? `Ya no pagas aparte «${names[0]}»`
                : `Ya no pagas aparte ${names.length} extras`,
            body: `Tu plan ${plan.name} ya lo incluye: ${names.join(', ')}.`,
            link: '/settings/saas-billing',
          },
        })
        .catch(() => undefined);
    }
  }

  /** Soft delete: marca el plan como inactivo. No se borra fisicamente
   * porque podria seguir referenciado por `tenant_subscriptions`. */
  async deactivate(planId: string): Promise<void> {
    const existing = await this.admin.subscriptionPlan.findUnique({ where: { id: planId } });
    if (!existing) {
      throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
    }
    await this.assertCanDeactivate(existing);
    await this.admin.subscriptionPlan.update({
      where: { id: planId },
      data: { isActive: false },
    });
  }

  /**
   * Un plan con tenants no se desactiva: dejarían de poder renovar o cambiar
   * desde su panel. Hay que pasarlos antes a otro plan.
   */
  private async assertCanDeactivate(plan: { id: string; slug: string }): Promise<void> {
    const slug = plan.slug;
    if (!REQUIRED_PLAN_SLUGS.has(slug)) {
      const inUse = await this.admin.tenantSubscription.count({
        where: { planId: plan.id, ...LIVE_IN_PLAN },
      });
      if (inUse > 0) {
        throw new ConflictException({
          code: 'plan_in_use',
          message: `Hay ${inUse} ${inUse === 1 ? 'tenant' : 'tenants'} en este plan: pásalos antes a otro.`,
          details: { tenants: inUse },
        });
      }
      return;
    }
    throw new BadRequestException({
      code: 'plan_required',
      message:
        slug === 'free'
          ? 'Las cuentas que aún tienen el plan gratuito siguen en él hasta pasar a Basic: no se puede desactivar.'
          : slug === 'basic'
            ? 'Las cuentas del plan gratuito pasan a Basic y es el plan por trastero de la web: no se puede desactivar.'
            : 'Las cuentas nuevas empiezan la prueba con este plan: no se puede desactivar.',
    });
  }

  /** Reglas que el formulario no puede expresar solo (dependen de otros campos). */
  private async assertCoherent(
    next: {
      slug: string;
      priceMonthly: number;
      priceYearly: number;
      maxUnits: number | null;
      includedUnits: number | null;
      tenantFeatures: TenantFeature[];
    },
    existing?: { includedUnits: number | null; priceMonthly: Prisma.Decimal },
  ): Promise<void> {
    if (next.priceYearly > 0 && next.priceYearly < next.priceMonthly) {
      throw new BadRequestException({
        code: 'plan_yearly_below_monthly',
        message: `El precio anual (${eur(next.priceYearly)}) no puede ser menor que el mensual (${eur(next.priceMonthly)}).`,
      });
    }
    if (next.includedUnits != null) {
      if (next.maxUnits != null && next.includedUnits > next.maxUnits) {
        throw new BadRequestException({
          code: 'plan_included_over_max',
          message: `Los trasteros incluidos (${next.includedUnits}) no pueden ser más que el máximo del plan (${next.maxUnits}).`,
        });
      }
      if (next.priceYearly > 0) {
        throw new BadRequestException({
          code: 'plan_per_unit_yearly',
          message:
            'Un plan por trastero solo se paga por meses: deja el precio anual a 0 (los trasteros cambian de un mes a otro).',
        });
      }
      // La cuota mínima es la de los trasteros incluidos al precio por trastero;
      // si no, la web dice «1 €/trastero, mínimo 25 €» y se cobra otra cosa.
      const touched =
        !existing ||
        existing.includedUnits !== next.includedUnits ||
        Number(existing.priceMonthly) !== next.priceMonthly;
      const unitPrice = touched ? await this.extraUnitPrice() : null;
      if (unitPrice != null && round2(next.includedUnits * unitPrice) !== next.priceMonthly) {
        throw new BadRequestException({
          code: 'plan_minimum_mismatch',
          message: `Con ${next.includedUnits} trasteros incluidos a ${eur(unitPrice)} (extra «Trasteros de más»), la cuota mínima tiene que ser ${eur(round2(next.includedUnits * unitPrice))}.`,
          details: { expected: round2(next.includedUnits * unitPrice), unitPrice },
        });
      }
    }
    // Un plan de serie sin funciones se rellena con las del código en el
    // siguiente despliegue: guardar la lista vacía no haría lo que dice.
    const code = PLAN_FEATURES[next.slug] ?? [];
    if (isSeededPlanSlug(next.slug) && code.length > 0 && next.tenantFeatures.length === 0) {
      throw new BadRequestException({
        code: 'plan_features_required',
        message:
          'Un plan de serie necesita al menos una función: sin ninguna, vuelve a tener las de serie en el siguiente despliegue.',
      });
    }
  }

  /**
   * Quitar el precio anual con cuentas que pagan por años las dejaría sin
   * cuota (y fuera del MRR): hay que pasarlas antes a mensual.
   */
  private async assertNoYearlyAccounts(planId: string): Promise<void> {
    const rows = await this.admin.tenantSubscription.findMany({
      where: { planId, billingCycle: 'yearly', ...LIVE_IN_PLAN },
      select: { tenant: { select: { id: true, name: true } } },
      take: 50,
    });
    if (rows.length === 0) return;
    const names = rows.map((r) => r.tenant.name);
    throw new ConflictException({
      code: 'plan_has_yearly_accounts',
      message: `${rows.length === 1 ? 'Una cuenta paga' : `${rows.length} cuentas pagan`} este plan por años: pásalas antes a mensual (${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''}).`,
      details: { tenants: rows.map((r) => ({ id: r.tenant.id, name: r.tenant.name })) },
    });
  }

  /**
   * El Price de Stripe pegado tiene que cobrar lo mismo que el plan: importe
   * (en céntimos), euros y periodicidad. El Checkout lo usa tal cual; si no,
   * la tarjeta del plan dice un precio y Stripe cobra otro. Sin Stripe
   * configurado (desarrollo y pruebas) no se puede comprobar y se guarda.
   */
  private async assertStripePrices(
    plan: {
      priceMonthly: number;
      priceYearly: number;
      stripePriceId: string | null;
      stripePriceIdYearly: string | null;
    },
    check: { monthly: boolean; yearly: boolean },
  ): Promise<void> {
    if (plan.stripePriceIdYearly && plan.priceYearly <= 0) {
      throw new BadRequestException({
        code: 'stripe_price_without_yearly',
        message: 'El plan no tiene precio anual: quita el Price anual de Stripe.',
      });
    }
    const pending: { id: string; amount: number; interval: 'month' | 'year'; label: string }[] = [];
    if (check.monthly && plan.stripePriceId) {
      pending.push({
        id: plan.stripePriceId,
        amount: plan.priceMonthly,
        interval: 'month',
        label: 'mensual',
      });
    }
    if (check.yearly && plan.stripePriceIdYearly) {
      pending.push({
        id: plan.stripePriceIdYearly,
        amount: plan.priceYearly,
        interval: 'year',
        label: 'anual',
      });
    }
    if (pending.length === 0 || !this.stripeGateway.isConfigured()) return;
    const stripe = this.stripeGateway.getClient();
    for (const p of pending) {
      let price: {
        unit_amount: number | null;
        currency: string;
        active: boolean;
        recurring: { interval: string; interval_count: number } | null;
      };
      try {
        price = await stripe.prices.retrieve(p.id);
      } catch {
        throw new BadRequestException({
          code: 'stripe_price_not_found',
          message: `Stripe no encuentra el Price ${p.label} ${p.id}.`,
        });
      }
      const problem = stripePriceProblem(price, { amount: p.amount, interval: p.interval });
      if (problem) {
        throw new BadRequestException({
          code: 'stripe_price_mismatch',
          message: `El Price ${p.label} de Stripe (${p.id}) ${problem}. Crea en Stripe un Price de ${eur(p.amount)} al ${p.interval === 'month' ? 'mes' : 'año'} en euros y pégalo.`,
        });
      }
    }
  }

  /** Una función retirada no se añade a un plan (el que ya la tuviera la conserva). */
  private assertNoNewRetiredFeature(next: readonly string[], current: readonly string[]): void {
    if (next.some((f) => isRetiredFeature(f) && !current.includes(f))) {
      throw new BadRequestException({
        code: 'feature_retired',
        message: 'Esa función está retirada: no se puede añadir a un plan.',
      });
    }
  }

  private slugTaken(): ConflictException {
    return new ConflictException({ code: 'slug_taken', message: 'Ese slug ya existe' });
  }

  private toDto(
    row: {
      id: string;
      slug: string;
      name: string;
      description?: string | null;
      priceMonthly: { toString(): string } | number;
      priceYearly?: { toString(): string } | number;
      currency?: string;
      features: unknown;
      tenantFeatures?: string[];
      stripePriceId: string | null;
      stripePriceIdYearly?: string | null;
      maxUnits?: number | null;
      maxFacilities?: number | null;
      maxUsers?: number | null;
      includedUnits?: number | null;
      isActive: boolean;
      isPublic?: boolean;
    },
    extraUnitPrice: number | null = null,
  ): SubscriptionPlanDto {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description ?? null,
      priceMonthly: Number(row.priceMonthly.toString()),
      priceYearly: row.priceYearly !== undefined ? Number(row.priceYearly.toString()) : 0,
      currency: row.currency ?? 'EUR',
      features: (row.features ?? {}) as Record<string, unknown>,
      // Las que tiene de verdad (un plan de serie sin lista usa las del código):
      // lo mismo que aplican el guard, la matriz y la comparativa de la web.
      tenantFeatures: resolvePlanFeatures({ slug: row.slug, tenantFeatures: row.tenantFeatures }),
      stripePriceId: row.stripePriceId,
      stripePriceIdYearly: row.stripePriceIdYearly ?? null,
      maxUnits: row.maxUnits ?? null,
      maxFacilities: row.maxFacilities ?? null,
      maxUsers: row.maxUsers ?? null,
      includedUnits: row.includedUnits ?? null,
      extraUnitPrice: row.includedUnits != null ? extraUnitPrice : null,
      isActive: row.isActive,
      isPublic: row.isPublic ?? true,
      seeded: isSeededPlanSlug(row.slug),
    };
  }
}

/**
 * Por qué un Price de Stripe no cobra lo que dice el plan (o null si cuadra).
 * El importe del plan es el que se cobra (con IVA incluido o, con precios +IVA,
 * la base a la que Stripe suma su tipo impositivo).
 */
export function stripePriceProblem(
  price: {
    unit_amount: number | null;
    currency: string;
    active: boolean;
    recurring: { interval: string; interval_count: number } | null;
  },
  expected: { amount: number; interval: 'month' | 'year' },
): string | null {
  if (!price.active) return 'está archivado';
  if (price.currency.toLowerCase() !== 'eur') return `cobra en ${price.currency.toUpperCase()}`;
  if (!price.recurring) return 'no es una suscripción (pago único)';
  if (price.recurring.interval !== expected.interval || price.recurring.interval_count !== 1) {
    const each = `${price.recurring.interval_count > 1 ? `${price.recurring.interval_count} ` : ''}${price.recurring.interval}`;
    return `se cobra cada ${each}`;
  }
  const cents = Math.round(expected.amount * 100);
  if (price.unit_amount !== cents) {
    return `cobra ${eur((price.unit_amount ?? 0) / 100)} y el plan ${eur(expected.amount)}`;
  }
  return null;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
