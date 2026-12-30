import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  computeSubscriptionCharge,
  expandIncludedFeatures,
  parseSepaMandateBands,
  resolvePlanFeatures,
  SEPA_ADDON_SLUG,
  SEPA_MANDATES_ADDON_SLUG,
  sepaMandateTier,
  sepaProIsBetter,
  sepaTierGroupFor,
  sepaTierNoticeKey,
  sepaTierPriceText,
  sepaTiersCatalog,
  sepaTiersNote,
  sepaTierSummary,
  type SepaContractPreviewDto,
  type SepaMandateBands,
  type SepaMandateTier,
  type SepaMandateTierStatusDto,
  type SepaTierGroup,
  type SepaTiersCatalogDto,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { CHARGEABLE_MANDATE_WHERE } from '../../common/sepa-remittance-guard';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { StripeGateway } from '../payments/stripe.gateway';

import { platformPricing } from './platform-pricing';
import { sepaTierNoticeMessage } from './sepa-mandate-tier-message';
import {
  assertStripeSubscriptionWritableInRecovery,
  isStripeSubscriptionFrozenInRecovery,
} from './stripe-subscription-guard';

import type { Env } from '../../config/env.schema';

const num = (v: unknown): number => Number(v ?? 0);
const r2 = (n: number): number => Math.round(n * 100) / 100;

/** Plan «Pro» para la comparación de Basic/Starter (el más barato con SEPA si no hay `pro`). */
const PRO_PLAN_SLUG = 'pro';

interface TierContext {
  tenantId: string;
  tenantName: string;
  billingEmail: string | null;
  /** El plan incluye SEPA (`included`), la tiene con el extra (`addon`) o no la tiene (null). */
  group: SepaTierGroup | null;
  /** Se le aplican los tramos (no exenta, no el negocio propio, con fecha de inicio ya pasada). */
  applies: boolean;
  since: Date | null;
  /** Los tramos de la suscripción (congelados) o los del catálogo. */
  bands: SepaMandateBands;
  bandsFrozen: boolean;
  /** Precio del extra SEPA que paga (o el del catálogo). */
  sepaPrice: number;
  planName: string;
  planMonthly: number;
  billingMode: string;
  billingCycle: string | null;
  stripeSubscriptionId: string | null;
  notices: string[];
  countedAt: Date | null;
  lastCount: number | null;
}

/**
 * Domiciliación SEPA de la plataforma por tramos de clientes domiciliados
 * (2026-12-05). Cuenta los mandatos SEPA activos y cobrables del tenant con sus
 * inquilinos (`CHARGEABLE_MANDATE_WHERE`, inquilinos no borrados ni de prueba)
 * antes de cada cobro de la cuota y deja el suplemento del tramo en el extra
 * interno «Domiciliaciones adicionales» (como los trasteros de más del Basic):
 * una línea más de la cuota por cualquier vía (Stripe, remesa SEPA, Redsys,
 * pago a mano), nunca aparte y nunca con el cupón.
 *
 * Solo se aplica a las suscripciones con `sepa_tiers_since` (las nuevas, quien
 * contrata el extra o cambia de plan desde el despliegue y las que el super
 * admin pasa con un cambio programado con aviso). Exentas y negocio propio,
 * nunca.
 */
@Injectable()
export class SepaMandateTiersService {
  private readonly logger = new Logger(SepaMandateTiersService.name);
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly stripeGateway: StripeGateway,
    private readonly email: EmailService,
    config: ConfigService<Env, true>,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  // ------------------------------------------------------------------ catálogo

  /** El extra interno (con sus tramos) y el precio del extra SEPA del catálogo. */
  async catalog(): Promise<{
    addon: {
      id: string;
      slug: string;
      name: string;
      stripeProductId: string | null;
    } | null;
    bands: SepaMandateBands;
    sepaPrice: number;
  }> {
    const [addon, sepa] = await Promise.all([
      this.admin.subscriptionAddon.findUnique({ where: { slug: SEPA_MANDATES_ADDON_SLUG } }),
      this.admin.subscriptionAddon.findUnique({
        where: { slug: SEPA_ADDON_SLUG },
        select: { priceMonthly: true },
      }),
    ]);
    return {
      addon: addon
        ? {
            id: addon.id,
            slug: addon.slug,
            name: addon.name,
            stripeProductId: addon.stripeProductId,
          }
        : null,
      bands: parseSepaMandateBands(addon?.amountBands),
      sepaPrice: num(sepa?.priceMonthly ?? 9),
    };
  }

  /** Para la web pública y el autoservicio: los tramos con sus notas. */
  async catalogDto(): Promise<SepaTiersCatalogDto> {
    const c = await this.catalog();
    return sepaTiersCatalog(c.bands, c.sepaPrice);
  }

  // ------------------------------------------------------------------ recuento

  /** Clientes domiciliados: mandatos activos y cobrables de inquilinos vivos y reales. */
  async countMandates(tenantId: string): Promise<number> {
    return this.admin.sepaMandate.count({
      where: {
        tenantId,
        ...CHARGEABLE_MANDATE_WHERE,
        customer: { deletedAt: null, isTest: false },
      },
    });
  }

  private async context(tenantId: string): Promise<TierContext | null> {
    const [sub, sepaRow, own, cat] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: {
          billingMode: true,
          billingCycle: true,
          stripeSubscriptionId: true,
          planPriceMonthly: true,
          sepaTiersSince: true,
          sepaTierBands: true,
          sepaTierNotices: true,
          sepaMandatesCount: true,
          sepaMandatesCountedAt: true,
          plan: {
            select: {
              name: true,
              slug: true,
              priceMonthly: true,
              tenantFeatures: true,
            },
          },
          tenant: {
            select: { name: true, billingEmail: true, billingExempt: true, deletedAt: true },
          },
        },
      }),
      this.admin.tenantSubscriptionAddon.findFirst({
        where: {
          tenantId,
          addon: { slug: SEPA_ADDON_SLUG },
          suspendedAt: null,
          cancelledAt: null,
        },
        select: { priceMonthly: true },
      }),
      this.admin.platformBillingSettings.findFirst({ select: { ownTenantId: true } }),
      this.catalog(),
    ]);
    if (!sub) return null;
    const features = expandIncludedFeatures(resolvePlanFeatures(sub.plan));
    const planGroup = sepaTierGroupFor(features);
    const group: SepaTierGroup | null =
      planGroup === 'included' ? 'included' : sepaRow ? 'addon' : null;
    const now = Date.now();
    const applies =
      !!group &&
      !sub.tenant.billingExempt &&
      !sub.tenant.deletedAt &&
      own?.ownTenantId !== tenantId &&
      !!sub.sepaTiersSince &&
      sub.sepaTiersSince.getTime() <= now;
    const frozen = sub.sepaTierBands != null;
    return {
      tenantId,
      tenantName: sub.tenant.name,
      billingEmail: sub.tenant.billingEmail,
      group,
      applies,
      since: sub.sepaTiersSince,
      bands: frozen ? parseSepaMandateBands(sub.sepaTierBands) : cat.bands,
      bandsFrozen: frozen,
      sepaPrice: sepaRow ? num(sepaRow.priceMonthly) : cat.sepaPrice,
      planName: sub.plan.name,
      planMonthly: num(sub.planPriceMonthly ?? sub.plan.priceMonthly),
      billingMode: sub.billingMode,
      billingCycle: sub.billingCycle,
      stripeSubscriptionId: sub.stripeSubscriptionId,
      notices: sub.sepaTierNotices,
      countedAt: sub.sepaMandatesCountedAt,
      lastCount: sub.sepaMandatesCount,
    };
  }

  // ------------------------------------------------------------------ estado

  /**
   * Estado de las domiciliaciones de un tenant (Suscripción, Remesas, ficha del
   * admin). null si no tiene SEPA. Cuenta ahora (es barato).
   */
  async status(tenantId: string): Promise<SepaMandateTierStatusDto | null> {
    const ctx = await this.context(tenantId);
    if (!ctx || !ctx.group) return null;
    const count = await this.countMandates(tenantId);
    const tier = sepaMandateTier(count, ctx.bands, ctx.group);
    const scheduled = ctx.applies ? null : await this.scheduledStart(tenantId);
    return {
      group: ctx.group,
      count,
      countedAt: new Date().toISOString(),
      tier,
      summary: sepaTierSummary(tier),
      supplementMonthly: ctx.applies ? tier.amount : 0,
      applies: ctx.applies,
      appliesFrom: ctx.applies
        ? (ctx.since?.toISOString() ?? null)
        : (scheduled?.toISOString() ?? ctx.since?.toISOString() ?? null),
      sepaPrice: ctx.sepaPrice,
      note: sepaTiersNote({ group: ctx.group, bands: ctx.bands, sepaPrice: ctx.sepaPrice }),
      proSuggestion: ctx.group === 'addon' ? await this.proSuggestion(ctx, tier) : null,
    };
  }

  /** Fecha del cambio programado que le empezará a aplicar los tramos (si lo hay). */
  private async scheduledStart(tenantId: string): Promise<Date | null> {
    const t = await this.admin.platformPriceChangeTarget.findFirst({
      where: { tenantId, status: 'pending', change: { kind: 'sepa_tiers', status: 'scheduled' } },
      select: { change: { select: { effectiveDate: true } } },
    });
    return t?.change.effectiveDate ?? null;
  }

  /**
   * Lo que vería al contratar el extra «Domiciliación SEPA»: el tramo en el que
   * caería con los clientes domiciliados que tiene ahora (y la nota). Al
   * contratarlo desde el despliegue se le aplican los tramos.
   */
  async contractPreview(tenantId: string): Promise<SepaContractPreviewDto> {
    const [count, cat, sub, own] = await Promise.all([
      this.countMandates(tenantId),
      this.catalog(),
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { sepaTierBands: true, tenant: { select: { billingExempt: true } } },
      }),
      this.admin.platformBillingSettings.findFirst({ select: { ownTenantId: true } }),
    ]);
    const bands = sub?.sepaTierBands != null ? parseSepaMandateBands(sub.sepaTierBands) : cat.bands;
    const tier = sepaMandateTier(count, bands, 'addon');
    return {
      count,
      priceText: sepaTierPriceText(tier, cat.sepaPrice),
      summary: sepaTierSummary(tier),
      note: sepaTiersNote({ group: 'addon', bands, sepaPrice: cat.sepaPrice }),
      applies: !sub?.tenant.billingExempt && own?.ownTenantId !== tenantId,
    };
  }

  /**
   * Suplemento del tramo con otro plan (vista previa de un cambio de plan): el
   * cambio de plan le aplica los tramos desde ese día (salvo exenta o el negocio
   * propio). 0 si con ese plan no tendría SEPA.
   */
  async supplementForPlan(
    tenantId: string,
    planFeatures: readonly string[],
    keepsSepaAddon: boolean,
  ): Promise<number> {
    const group: SepaTierGroup | null = planFeatures.includes('sepa')
      ? 'included'
      : keepsSepaAddon
        ? 'addon'
        : null;
    if (!group) return 0;
    const [sub, own, cat] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        select: { sepaTierBands: true, tenant: { select: { billingExempt: true } } },
      }),
      this.admin.platformBillingSettings.findFirst({ select: { ownTenantId: true } }),
      this.catalog(),
    ]);
    if (!sub || sub.tenant.billingExempt || own?.ownTenantId === tenantId) return 0;
    const bands = sub.sepaTierBands != null ? parseSepaMandateBands(sub.sepaTierBands) : cat.bands;
    return sepaMandateTier(await this.countMandates(tenantId), bands, group).amount;
  }

  /** Con su volumen, ¿le sale mejor el Pro? (cálculo único de la cuota). */
  private async proSuggestion(
    ctx: TierContext,
    tier: SepaMandateTier,
  ): Promise<SepaMandateTierStatusDto['proSuggestion']> {
    const pro = await this.admin.subscriptionPlan.findFirst({
      where: { slug: PRO_PLAN_SLUG, isActive: true },
      select: { name: true, priceMonthly: true },
    });
    if (!pro) return null;
    const pricing = await platformPricing(this.admin);
    // Lo que pagará por el plan y la domiciliación en el tramo siguiente (o el
    // de ahora, si ya está en el último).
    const nextAmount = tier.over || tier.lastBand ? tier.amount : (tier.nextAmount ?? tier.amount);
    const current = computeSubscriptionCharge({
      plan: { name: ctx.planName, priceMonthly: ctx.planMonthly, priceYearly: null },
      cycle: 'monthly',
      addons: [
        { name: 'Domiciliación SEPA', unitPrice: ctx.sepaPrice, quantity: 1 },
        { name: 'Domiciliaciones adicionales', unitPrice: nextAmount, quantity: 1 },
      ],
      pricing,
    });
    const proTier = sepaMandateTier(tier.count, ctx.bands, 'included');
    const proCharge = computeSubscriptionCharge({
      plan: { name: pro.name, priceMonthly: num(pro.priceMonthly), priceYearly: null },
      cycle: 'monthly',
      addons: [{ name: 'Domiciliaciones adicionales', unitPrice: proTier.amount, quantity: 1 }],
      pricing,
    });
    if (!sepaProIsBetter(current.total, proCharge.total)) return null;
    return { planName: pro.name, monthly: proCharge.total, currentMonthly: current.total };
  }

  // ------------------------------------------------------------------ aplicar

  /**
   * Desde ahora se le aplican los tramos (al contratar el extra SEPA o al
   * cambiar de plan: lo segundo ya lo hace un disparador). No toca a quien ya
   * los tiene.
   */
  async startApplying(tenantId: string, at = new Date()): Promise<void> {
    if (await isStripeSubscriptionFrozenInRecovery(this.admin, tenantId)) return;
    await this.admin.tenantSubscription.updateMany({
      where: { tenantId, sepaTiersSince: null },
      data: { sepaTiersSince: at },
    });
  }

  /**
   * Cambio programado ya en vigor: le aplica los tramos del cambio (congelados)
   * desde hoy. Devuelve false si la cuenta ya no está.
   */
  async applyScheduled(tenantId: string, bands: SepaMandateBands): Promise<boolean> {
    if (await isStripeSubscriptionFrozenInRecovery(this.admin, tenantId)) return false;
    const done = await this.admin.tenantSubscription.updateMany({
      where: { tenantId, tenant: { deletedAt: null } },
      data: {
        sepaTiersSince: new Date(),
        sepaTierBands: bands as unknown as Prisma.InputJsonValue,
      },
    });
    if (done.count === 0) return false;
    await this.sync(tenantId).catch((err: unknown) =>
      this.logger.warn(`[sepa] tramos de ${tenantId} tras el cambio programado: ${String(err)}`),
    );
    return true;
  }

  // ------------------------------------------------------------------ poner al día

  /**
   * Pone al día el suplemento del tramo de un tenant: cuenta sus clientes
   * domiciliados, guarda el recuento, deja (o quita) la fila del extra interno
   * con el suplemento (y su línea en Stripe si paga por Stripe) y manda el
   * aviso del 90 % del tramo si toca. Se llama antes de cada cobro de la cuota
   * (remesa SEPA, Redsys) y cada mañana. Devuelve si ha cambiado algo.
   */
  async sync(tenantId: string, opts: { notify?: boolean } = {}): Promise<boolean> {
    if (await isStripeSubscriptionFrozenInRecovery(this.admin, tenantId)) return false;
    const ctx = await this.context(tenantId);
    const cat = await this.catalog();
    if (!ctx || !cat.addon) return false;
    const count = ctx.group ? await this.countMandates(tenantId) : 0;
    // Congela los tramos del catálogo la primera vez que se le aplican.
    if (ctx.applies && !ctx.bandsFrozen) {
      await this.admin.tenantSubscription.update({
        where: { tenantId },
        data: { sepaTierBands: ctx.bands as unknown as Prisma.InputJsonValue },
      });
    }
    if (ctx.group) {
      await this.admin.tenantSubscription.update({
        where: { tenantId },
        data: { sepaMandatesCount: count, sepaMandatesCountedAt: new Date() },
      });
    }
    const tier = ctx.group ? sepaMandateTier(count, ctx.bands, ctx.group) : null;
    const amount = ctx.applies && tier ? tier.amount : 0;
    const changed = await this.setSupplement(ctx, cat.addon, amount);
    if (ctx.applies && tier && opts.notify !== false) {
      await this.maybeNotify(ctx, tier).catch((err: unknown) =>
        this.logger.warn(`[sepa] aviso de tramo a ${tenantId}: ${String(err)}`),
      );
    }
    return changed;
  }

  /** La fila del extra interno con el suplemento (y su línea de Stripe). */
  private async setSupplement(
    ctx: TierContext,
    addon: { id: string; slug: string; name: string; stripeProductId: string | null },
    amount: number,
  ): Promise<boolean> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      ctx.tenantId,
      'ajustar el suplemento de domiciliaciones en Stripe',
    );
    const row = await this.admin.tenantSubscriptionAddon.findUnique({
      where: { tenantId_addonId: { tenantId: ctx.tenantId, addonId: addon.id } },
    });
    if (amount <= 0) {
      if (!row) return false;
      if (row.billingMode === 'stripe' && row.stripeSubscriptionItemId) {
        // Sin abonar lo ya cobrado: deja de contar desde la próxima factura.
        await this.deleteStripeItem(row.stripeSubscriptionItemId);
      }
      await this.admin.tenantSubscriptionAddon.delete({ where: { id: row.id } });
      return true;
    }
    const current =
      row ??
      (await this.admin.tenantSubscriptionAddon.create({
        data: {
          tenantId: ctx.tenantId,
          addonId: addon.id,
          priceMonthly: amount,
          quantity: 1,
          // Nunca un cobro aparte: va con la cuota.
          nextChargeAt: null,
          notes: 'Suplemento por tramo de clientes domiciliados (SEPA)',
        },
      }));
    const samePrice = num(current.priceMonthly) === amount;
    const onStripe = ctx.billingMode === 'stripe' && !!ctx.stripeSubscriptionId;
    if (onStripe) {
      const linked = current.billingMode === 'stripe' && !!current.stripeSubscriptionItemId;
      if (linked && samePrice && !current.suspendedAt) return !row;
      try {
        const itemId = await this.upsertStripeItem(
          current.id,
          current.stripeSubscriptionItemId,
          ctx,
          addon,
          amount,
        );
        await this.admin.tenantSubscriptionAddon.update({
          where: { id: current.id },
          data: {
            priceMonthly: amount,
            quantity: 1,
            billingMode: 'stripe',
            stripeSubscriptionItemId: itemId,
            nextChargeAt: null,
            suspendedAt: null,
          },
        });
      } catch (err) {
        // Si Stripe falla no se marca nada: mañana se vuelve a intentar.
        this.logger.warn(`[sepa] línea del tramo en Stripe (${ctx.tenantId}): ${String(err)}`);
        if (!samePrice) {
          await this.admin.tenantSubscriptionAddon.update({
            where: { id: current.id },
            data: { priceMonthly: amount },
          });
        }
      }
      return true;
    }
    if (
      row &&
      samePrice &&
      row.billingMode !== 'stripe' &&
      !row.suspendedAt &&
      !row.nextChargeAt &&
      row.quantity === 1
    ) {
      return false;
    }
    if (current.billingMode === 'stripe' && current.stripeSubscriptionItemId) {
      await this.deleteStripeItem(current.stripeSubscriptionItemId).catch(() => undefined);
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: current.id },
      data: {
        priceMonthly: amount,
        quantity: 1,
        billingMode: 'manual',
        stripeSubscriptionItemId: null,
        nextChargeAt: null,
        suspendedAt: null,
      },
    });
    return true;
  }

  /**
   * Línea del suplemento en la suscripción de Stripe, con su propio importe
   * (`price_data`) sobre el producto del extra y el intervalo de la
   * suscripción (en una anual, el año entero). Sin prorrateo.
   */
  private async upsertStripeItem(
    tenantAddonId: string,
    linkedItemId: string | null,
    ctx: TierContext,
    addon: { id: string; slug: string; name: string; stripeProductId: string | null },
    amount: number,
  ): Promise<string> {
    if (!this.stripeGateway.isConfigured()) throw new Error('Stripe no está configurado');
    const stripe = this.stripeGateway.getClient();
    const product = addon.stripeProductId ?? (await this.ensureProduct(addon));
    const yearly = ctx.billingCycle === 'yearly';
    const priceData = {
      currency: 'eur',
      product,
      unit_amount: Math.round(amount * (yearly ? 12 : 1) * 100),
      recurring: { interval: yearly ? ('year' as const) : ('month' as const) },
    };
    const metadata = { kind: 'addon', tenantAddonId, addonId: addon.id };
    let existing = linkedItemId;
    if (!existing) {
      const items = await stripe.subscriptionItems.list({
        subscription: ctx.stripeSubscriptionId!,
        limit: 100,
      });
      existing = items.data.find((i) => i.metadata?.tenantAddonId === tenantAddonId)?.id ?? null;
    }
    const item = existing
      ? await stripe.subscriptionItems.update(existing, {
          price_data: priceData,
          quantity: 1,
          proration_behavior: 'none',
          metadata,
        })
      : await stripe.subscriptionItems.create({
          subscription: ctx.stripeSubscriptionId!,
          price_data: priceData,
          quantity: 1,
          proration_behavior: 'none',
          metadata,
        });
    return item.id;
  }

  private async ensureProduct(addon: { id: string; slug: string; name: string }): Promise<string> {
    const stripe = this.stripeGateway.getClient();
    const product = await stripe.products.create({
      name: addon.name,
      metadata: { addonId: addon.id, slug: addon.slug },
    });
    await this.admin.subscriptionAddon.update({
      where: { id: addon.id },
      data: { stripeProductId: product.id },
    });
    return product.id;
  }

  private async deleteStripeItem(itemId: string): Promise<void> {
    if (!this.stripeGateway.isConfigured()) return;
    try {
      await this.stripeGateway
        .getClient()
        .subscriptionItems.del(itemId, { proration_behavior: 'none' });
    } catch (err) {
      if ((err as { code?: string }).code === 'resource_missing') return;
      throw err;
    }
  }

  // ------------------------------------------------------------------ avisos

  /**
   * Aviso al llegar al 90 % de un tramo (o al pasar del último): uno por tramo
   * y suscripción, reservado en la propia suscripción (sin repetir entre
   * réplicas). Por encima del último tramo de Pro/Administrador, además, al
   * super admin para darle un precio a medida.
   */
  private async maybeNotify(ctx: TierContext, tier: SepaMandateTier): Promise<void> {
    const key = sepaTierNoticeKey(tier);
    if (!key || ctx.notices.includes(key)) return;
    const claim = await this.admin.tenantSubscription.updateMany({
      where: { tenantId: ctx.tenantId, NOT: { sepaTierNotices: { has: key } } },
      data: { sepaTierNotices: { push: key } },
    });
    if (claim.count === 0) return;
    const pricing = await platformPricing(this.admin);
    const pro = ctx.group === 'addon' ? await this.proSuggestion(ctx, tier) : null;
    const price = (supplement: number) =>
      ctx.group === 'addon' ? r2(ctx.sepaPrice + supplement) : supplement;
    const message = sepaTierNoticeMessage({
      tenantName: ctx.tenantName,
      group: tier.group,
      count: tier.count,
      upTo: tier.upTo,
      over: tier.over,
      currentPrice: price(tier.amount),
      nextPrice: tier.nextAmount != null ? price(tier.nextAmount) : null,
      includeVat: pricing.includeVat,
      pro,
      link: `${this.webBaseUrl}/settings/saas-billing`,
    });
    await this.admin.notification
      .create({
        data: {
          tenantId: ctx.tenantId,
          type: 'billing.sepa_tier',
          title: message.subject,
          body: sepaTierSummary(tier),
          link: '/settings/saas-billing',
        },
      })
      .catch(() => undefined);
    for (const to of await this.recipients(ctx.tenantId, ctx.billingEmail)) {
      await this.email
        .sendRendered({ to, kind: 'sepa_tier', aboutTenantId: ctx.tenantId, ...message })
        .catch((err: unknown) =>
          this.logger.warn(`[sepa] correo de tramo a ${to}: ${String(err)}`),
        );
    }
    if (tier.over && tier.group === 'included') await this.flagCustomPricing(ctx, tier);
  }

  /** Propietarios activos y verificados más el email de facturación. */
  private async recipients(tenantId: string, billingEmail: string | null): Promise<string[]> {
    const owners = await this.admin.user.findMany({
      where: { tenantId, role: 'owner', isActive: true, emailVerifiedAt: { not: null } },
      select: { email: true },
    });
    return [
      ...new Set(
        [billingEmail, ...owners.map((o) => o.email)]
          .filter((e): e is string => !!e)
          .map((e) => e.toLowerCase()),
      ),
    ];
  }

  /** Más clientes domiciliados que el último tramo: seguimiento y aviso al super admin. */
  private async flagCustomPricing(ctx: TierContext, tier: SepaMandateTier): Promise<void> {
    const title = 'Precio a medida: domiciliación SEPA por encima del último tramo';
    const open = await this.admin.tenantFollowup.count({
      where: { tenantId: ctx.tenantId, status: 'pending', title },
    });
    if (open > 0) return;
    const note = `Tiene el plan ${ctx.planName} y ${tier.count} clientes domiciliados, más de los ${tier.upTo} del último tramo. Se le cobra el último tramo hasta que le des un precio a medida.`;
    await this.admin.tenantFollowup.create({
      data: { tenantId: ctx.tenantId, title, note, dueDate: todayInTimezone('Europe/Madrid') },
    });
    await this.admin.superAdminNotification.create({
      data: {
        type: 'tenant.custom_pricing',
        title: `${ctx.tenantName} necesita un precio a medida (domiciliación SEPA)`,
        body: note,
        link: `/admin/tenants/${ctx.tenantId}`,
      },
    });
  }

  // ------------------------------------------------------------------ tarea diaria

  /**
   * Tarea diaria: pone al día el tramo de todas las cuentas con SEPA (por el
   * plan o con el extra) y quita el suplemento de las que ya no la tienen.
   */
  async syncAll(): Promise<number> {
    const cat = await this.catalog();
    if (!cat.addon) return 0;
    const [withAddon, withRow, subs] = await Promise.all([
      this.admin.tenantSubscriptionAddon.findMany({
        where: { addon: { slug: SEPA_ADDON_SLUG }, tenant: { deletedAt: null } },
        select: { tenantId: true },
      }),
      this.admin.tenantSubscriptionAddon.findMany({
        where: { addonId: cat.addon.id },
        select: { tenantId: true },
      }),
      this.admin.tenantSubscription.findMany({
        where: { tenant: { deletedAt: null } },
        select: { tenantId: true, plan: { select: { slug: true, tenantFeatures: true } } },
      }),
    ]);
    const ids = new Set<string>([
      ...withAddon.map((r) => r.tenantId),
      ...withRow.map((r) => r.tenantId),
      ...subs
        .filter((s) => expandIncludedFeatures(resolvePlanFeatures(s.plan)).includes('sepa'))
        .map((s) => s.tenantId),
    ]);
    let changed = 0;
    for (const tenantId of ids) {
      try {
        if (await this.sync(tenantId)) changed += 1;
      } catch (err) {
        this.logger.warn(`[sepa] tramo de ${tenantId}: ${String(err)}`);
      }
    }
    return changed;
  }

  // ------------------------------------------------------------------ cambio programado

  /**
   * Cuentas con SEPA a las que aún no se les aplican los tramos (o con otros
   * tramos que los del catálogo): las del cambio programado `sepa_tiers`.
   * Fuera las exentas y el negocio propio (nunca pagan tramos).
   */
  async scheduleTargets(bands: SepaMandateBands): Promise<
    {
      tenantId: string;
      tenantName: string;
      tenantSlug: string;
      count: number;
      group: SepaTierGroup;
      currentAmount: number;
      newAmount: number;
      billingMode: string;
      viaStripe: boolean;
      cycle: 'monthly' | 'yearly';
    }[]
  > {
    const own = await this.admin.platformBillingSettings.findFirst({
      select: { ownTenantId: true },
    });
    const subs = await this.admin.tenantSubscription.findMany({
      where: {
        tenant: { deletedAt: null, status: { not: 'cancelled' }, billingExempt: false },
        ...(own?.ownTenantId ? { tenantId: { not: own.ownTenantId } } : {}),
      },
      select: {
        tenantId: true,
        billingMode: true,
        billingCycle: true,
        stripeSubscriptionId: true,
        sepaTiersSince: true,
        sepaTierBands: true,
        plan: { select: { slug: true, tenantFeatures: true } },
        tenant: {
          select: {
            name: true,
            slug: true,
            subscriptionAddons: {
              where: { addon: { slug: SEPA_ADDON_SLUG }, suspendedAt: null, cancelledAt: null },
              select: { id: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const out = [];
    for (const s of subs) {
      const included = expandIncludedFeatures(resolvePlanFeatures(s.plan)).includes('sepa');
      const group: SepaTierGroup | null = included
        ? 'included'
        : s.tenant.subscriptionAddons.length > 0
          ? 'addon'
          : null;
      if (!group) continue;
      const appliesNow = !!s.sepaTiersSince && s.sepaTiersSince.getTime() <= Date.now();
      const current = appliesNow ? parseSepaMandateBands(s.sepaTierBands) : null;
      // Ya con estos mismos tramos: no cambia nada.
      if (current && JSON.stringify(current) === JSON.stringify(bands)) continue;
      const count = await this.countMandates(s.tenantId);
      out.push({
        tenantId: s.tenantId,
        tenantName: s.tenant.name,
        tenantSlug: s.tenant.slug,
        count,
        group,
        currentAmount: current ? sepaMandateTier(count, current, group).amount : 0,
        newAmount: sepaMandateTier(count, bands, group).amount,
        billingMode: s.billingMode,
        viaStripe: s.billingMode === 'stripe' && !!s.stripeSubscriptionId,
        cycle: s.billingCycle === 'yearly' ? ('yearly' as const) : ('monthly' as const),
      });
    }
    return out;
  }
}
