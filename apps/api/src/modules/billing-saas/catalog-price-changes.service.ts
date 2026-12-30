import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';
import {
  EXTRA_UNITS_ADDON_SLUG,
  addonUnitPrice,
  earliestPriceChangeDate,
  listPriceMonthlyNet,
  parseAddonPriceTiers,
  priceChangeDateProblem,
  parseSepaMandateBands,
  SEPA_MANDATES_ADDON_SLUG,
  sepaMandateTier,
  sepaTiersNote,
  type SepaMandateBands,
  type PriceChangeDetailDto,
  type PriceChangeDto,
  type PriceChangeKind,
  type PriceChangePreviewDto,
  type PriceChangeTargetDto,
  type PriceChangeTargetPreviewDto,
  type SchedulePriceChangeInput,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { assertRecoveryStripeSubscriptionWriteAllowed } from '../../common/recovery/recovery-charge-guard';
import { SuperAdminAuditService } from '../admin/super-admin-audit.service';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { EmailService } from '../email/email.service';
import { StripeGateway } from '../payments/stripe.gateway';

import {
  priceChangeCancelledMessage,
  priceChangeNoticeMessage,
} from './catalog-price-change-message';
import { PlatformDunningService } from './platform-dunning.service';
import { platformPricing, type PlatformPricing } from './platform-pricing';
import { sepaTiersStartMessage } from './sepa-mandate-tier-message';
import { SepaMandateTiersService } from './sepa-mandate-tiers.service';
import { assertStripeSubscriptionWritableInRecovery } from './stripe-subscription-guard';

import type { Env } from '../../config/env.schema';

const r2 = (n: number): number => Math.round(n * 100) / 100;
const ymd = (d: Date): string => d.toISOString().slice(0, 10);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));

/** Cuentas vivas: ni borradas ni dadas de baja. */
const LIVE_TENANT = { deletedAt: null, status: { not: 'cancelled' as const } };

interface ItemInfo {
  kind: PriceChangeKind;
  id: string;
  name: string;
  newMonthly: number;
  newYearly: number | null;
  stripePriceId: string | null;
  stripePriceIdYearly: string | null;
  /** Extra con precio por tramos (el precio nuevo depende de la cantidad). */
  tiers: ReturnType<typeof parseAddonPriceTiers>;
  /** «Trasteros de más» del plan por trastero: su precio va en la suscripción. */
  extraUnits: boolean;
  /** Empezar a aplicar los tramos de domiciliaciones SEPA (con estos tramos). */
  sepaBands: SepaMandateBands | null;
}

const targetTypeOf = (kind: string) =>
  kind === 'plan'
    ? 'subscription_plan'
    : kind === 'sepa_tiers'
      ? 'sepa_tiers'
      : 'subscription_addon';

/**
 * Cambios de precio del catálogo con fecha de entrada en vigor y aviso
 * (mejora 5 de «Catálogo y precios», 2026-12-04).
 *
 * El precio va congelado en cada suscripción (plan, decisión 6), en la fila del
 * extra contratado, y el del trastero de más en la suscripción (decisión 14).
 * Guardar un precio nuevo en el catálogo solo vale para altas y cambios de plan.
 * Para llevarlo también a quienes ya lo tienen:
 *  1. Vista previa: a quién afecta (los que pagan otro precio), cuántos pagan
 *     por Stripe y el MRR de esas cuentas antes y después (sin cupones).
 *  2. Programar con fecha (≥ 30 días): se fija la lista, se avisa a cada cuenta
 *     por correo y en su panel (con su derecho a darse de baja antes), y queda
 *     en el registro del super admin.
 *  3. Una tarea diaria lo aplica ese día: precio congelado nuevo y, si paga por
 *     Stripe, la línea de su suscripción con el Price nuevo, sin prorrateo (vale
 *     desde la siguiente renovación). Lo ya vencido no se recalcula: la cuota
 *     pendiente, en todo caso, ya la cobra cada vía con su importe.
 */
@Injectable()
export class CatalogPriceChangesService {
  private readonly logger = new Logger(CatalogPriceChangesService.name);
  private readonly webBaseUrl: string;

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly email: EmailService,
    private readonly dunning: PlatformDunningService,
    private readonly stripeGateway: StripeGateway,
    private readonly superAdminAudit: SuperAdminAuditService,
    private readonly sepaTiers: SepaMandateTiersService,
    config: ConfigService<Env, true>,
  ) {
    this.webBaseUrl = config.get('WEB_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  // ------------------------------------------------------------------ vista previa

  async preview(kind: PriceChangeKind, itemId: string): Promise<PriceChangePreviewDto> {
    const item = await this.item(kind, itemId);
    const pricing = await platformPricing(this.admin);
    const { targets, alreadyAtPrice } = await this.targetsFor(item, pricing);
    const scheduled = await this.admin.platformPriceChange.findFirst({
      where: { kind, itemId, status: 'scheduled' },
    });
    return {
      kind,
      itemId,
      itemName: item.name,
      newPriceMonthly: item.newMonthly,
      newPriceYearly: item.newYearly,
      pricesIncludeVat: pricing.includeVat,
      earliestDate: earliestPriceChangeDate(ymd(todayInTimezone())),
      targets,
      alreadyAtPrice,
      stripeCount: targets.filter((t) => t.viaStripe).length,
      exemptCount: targets.filter((t) => t.exempt).length,
      mrrBefore: r2(targets.filter((t) => !t.exempt).reduce((s, t) => s + t.monthlyNetBefore, 0)),
      mrrAfter: r2(targets.filter((t) => !t.exempt).reduce((s, t) => s + t.monthlyNetAfter, 0)),
      scheduled: scheduled ? await this.toDto(scheduled) : null,
    };
  }

  /** El plan o extra con su precio de catálogo de hoy (el que se llevará a los actuales). */
  private async item(kind: PriceChangeKind, itemId: string): Promise<ItemInfo> {
    if (kind === 'plan') {
      const p = await this.admin.subscriptionPlan.findUnique({ where: { id: itemId } });
      if (!p)
        throw new NotFoundException({ code: 'plan_not_found', message: 'Plan no encontrado' });
      const yearly =
        Number(p.priceYearly) > 0 && p.includedUnits == null ? Number(p.priceYearly) : null;
      return {
        kind,
        id: p.id,
        name: p.name,
        newMonthly: Number(p.priceMonthly),
        newYearly: yearly,
        stripePriceId: p.stripePriceId,
        stripePriceIdYearly: yearly ? p.stripePriceIdYearly : null,
        tiers: [],
        extraUnits: false,
        sepaBands: null,
      };
    }
    const a = await this.admin.subscriptionAddon.findUnique({ where: { id: itemId } });
    if (kind === 'sepa_tiers') {
      if (!a || a.slug !== SEPA_MANDATES_ADDON_SLUG) {
        throw new NotFoundException({
          code: 'addon_not_found',
          message: 'No es el extra de las domiciliaciones SEPA',
        });
      }
      return {
        kind,
        id: a.id,
        name: 'Tramos de la domiciliación SEPA',
        newMonthly: 0,
        newYearly: null,
        stripePriceId: null,
        stripePriceIdYearly: null,
        tiers: [],
        extraUnits: false,
        sepaBands: parseSepaMandateBands(a.amountBands),
      };
    }
    if (!a)
      throw new NotFoundException({ code: 'addon_not_found', message: 'Extra no encontrado' });
    if (a.slug === SEPA_MANDATES_ADDON_SLUG) {
      throw new BadRequestException({
        code: 'use_sepa_tiers',
        message:
          'Este extra va por tramos de clientes domiciliados: programa «Aplicar los tramos a las cuentas actuales».',
      });
    }
    return {
      kind,
      id: a.id,
      name: a.name,
      newMonthly: Number(a.priceMonthly),
      newYearly: null,
      stripePriceId: a.stripePriceId,
      stripePriceIdYearly: null,
      tiers: parseAddonPriceTiers(a.priceTiers),
      extraUnits: a.slug === EXTRA_UNITS_ADDON_SLUG,
      sepaBands: null,
    };
  }

  /** Cuentas que pagan otro precio que el del catálogo (las que cambiarían). */
  private async targetsFor(
    item: ItemInfo,
    pricing: PlatformPricing,
  ): Promise<{ targets: PriceChangeTargetPreviewDto[]; alreadyAtPrice: number }> {
    const targets: PriceChangeTargetPreviewDto[] = [];
    let alreadyAtPrice = 0;
    const net = (monthly: number, yearly: number | null, cycle: 'monthly' | 'yearly', q = 1) =>
      listPriceMonthlyNet({ monthly, yearly, cycle, quantity: q, ...pricing });

    if (item.sepaBands) {
      // Cuentas con SEPA sin los tramos (o con otros): el suplemento de hoy y el
      // que pagarían con sus clientes domiciliados de hoy.
      const rows = await this.sepaTiers.scheduleTargets(item.sepaBands);
      for (const r of rows) {
        targets.push({
          tenantId: r.tenantId,
          tenantName: r.tenantName,
          tenantSlug: r.tenantSlug,
          tenantAddonId: null,
          quantity: r.count,
          currentMonthly: r.currentAmount,
          currentYearly: null,
          newMonthly: r.newAmount,
          newYearly: null,
          cycle: r.cycle,
          billingMode: r.billingMode,
          viaStripe: r.viaStripe,
          exempt: false,
          monthlyNetBefore: net(r.currentAmount, null, 'monthly'),
          monthlyNetAfter: net(r.newAmount, null, 'monthly'),
        });
      }
      return { targets, alreadyAtPrice };
    }

    if (item.kind === 'plan' || item.extraUnits) {
      const subs = await this.admin.tenantSubscription.findMany({
        where: item.extraUnits
          ? { tenant: LIVE_TENANT, plan: { includedUnits: { not: null } } }
          : { tenant: LIVE_TENANT, planId: item.id },
        include: {
          plan: { select: { priceMonthly: true, priceYearly: true } },
          tenant: { select: { id: true, name: true, slug: true, billingExempt: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      // Cantidad de trasteros de más de cada cuenta (para el MRR).
      const unitRows = item.extraUnits
        ? await this.admin.tenantSubscriptionAddon.findMany({
            where: {
              tenantId: { in: subs.map((s) => s.tenantId) },
              addon: { slug: EXTRA_UNITS_ADDON_SLUG },
            },
            select: { tenantId: true, quantity: true },
          })
        : [];
      for (const s of subs) {
        const cycle: 'monthly' | 'yearly' = s.billingCycle === 'yearly' ? 'yearly' : 'monthly';
        const viaStripe = s.billingMode === 'stripe' && !!s.stripeSubscriptionId;
        if (item.extraUnits) {
          const current = numOrNull(s.extraUnitPrice) ?? item.newMonthly;
          if (current === item.newMonthly) {
            alreadyAtPrice += 1;
            continue;
          }
          const qty = unitRows.find((u) => u.tenantId === s.tenantId)?.quantity ?? 0;
          targets.push({
            tenantId: s.tenantId,
            tenantName: s.tenant.name,
            tenantSlug: s.tenant.slug,
            tenantAddonId: null,
            quantity: qty,
            currentMonthly: current,
            currentYearly: null,
            newMonthly: item.newMonthly,
            newYearly: null,
            cycle: 'monthly',
            billingMode: s.billingMode,
            viaStripe,
            exempt: s.tenant.billingExempt,
            monthlyNetBefore: net(current, null, 'monthly', qty),
            monthlyNetAfter: net(item.newMonthly, null, 'monthly', qty),
          });
          continue;
        }
        const currentMonthly = numOrNull(s.planPriceMonthly) ?? Number(s.plan.priceMonthly);
        const currentYearlyRaw = numOrNull(s.planPriceYearly) ?? Number(s.plan.priceYearly);
        const currentYearly = currentYearlyRaw > 0 ? currentYearlyRaw : null;
        const same =
          currentMonthly === item.newMonthly &&
          (cycle !== 'yearly' || (currentYearly ?? null) === item.newYearly);
        if (same) {
          alreadyAtPrice += 1;
          continue;
        }
        targets.push({
          tenantId: s.tenantId,
          tenantName: s.tenant.name,
          tenantSlug: s.tenant.slug,
          tenantAddonId: null,
          quantity: 1,
          currentMonthly,
          currentYearly,
          newMonthly: item.newMonthly,
          newYearly: item.newYearly,
          cycle,
          billingMode: s.billingMode,
          viaStripe,
          exempt: s.tenant.billingExempt,
          monthlyNetBefore: net(currentMonthly, currentYearly, cycle),
          monthlyNetAfter: net(item.newMonthly, item.newYearly, cycle),
        });
      }
      return { targets, alreadyAtPrice };
    }

    // Extra (no el de los trasteros de más): cada fila contratada y en vigor.
    const rows = await this.admin.tenantSubscriptionAddon.findMany({
      where: { addonId: item.id, suspendedAt: null, cancelledAt: null, tenant: LIVE_TENANT },
      include: {
        tenant: {
          select: {
            id: true,
            name: true,
            slug: true,
            billingExempt: true,
            subscription: { select: { billingMode: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    for (const r of rows) {
      const current = Number(r.priceMonthly);
      const next = addonUnitPrice(item.newMonthly, item.tiers, r.quantity);
      if (current === next) {
        alreadyAtPrice += 1;
        continue;
      }
      targets.push({
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        tenantSlug: r.tenant.slug,
        tenantAddonId: r.id,
        quantity: r.quantity,
        currentMonthly: current,
        currentYearly: null,
        newMonthly: next,
        newYearly: null,
        cycle: 'monthly',
        billingMode: r.billingMode ?? r.tenant.subscription?.billingMode ?? 'manual',
        viaStripe: r.billingMode === 'stripe' && !!r.stripeSubscriptionItemId,
        exempt: r.tenant.billingExempt,
        monthlyNetBefore: net(current, null, 'monthly', r.quantity),
        monthlyNetAfter: net(next, null, 'monthly', r.quantity),
      });
    }
    return { targets, alreadyAtPrice };
  }

  // ------------------------------------------------------------------ programar

  async schedule(input: SchedulePriceChangeInput, superAdminId: string): Promise<PriceChangeDto> {
    const today = ymd(todayInTimezone());
    const problem = priceChangeDateProblem(input.effectiveDate, today);
    if (problem) {
      throw new BadRequestException({
        code: 'price_change_too_soon',
        message: problem,
        details: { earliestDate: earliestPriceChangeDate(today) },
      });
    }
    const item = await this.item(input.kind, input.itemId);
    const pricing = await platformPricing(this.admin);
    const { targets } = await this.targetsFor(item, pricing);
    const excluded = new Set(input.excludedTenantIds);
    const chosen = targets.filter((t) => !excluded.has(t.tenantId));
    if (chosen.length === 0) {
      throw new BadRequestException({
        code: 'price_change_no_targets',
        message:
          'No hay ninguna cuenta a la que cambiarle el precio: todas pagan ya el del catálogo.',
      });
    }
    let change;
    try {
      change = await this.admin.platformPriceChange.create({
        data: {
          kind: item.kind,
          itemId: item.id,
          itemName: item.name,
          newPriceMonthly: item.newMonthly,
          newPriceYearly: item.newYearly,
          stripePriceId: item.stripePriceId,
          stripePriceIdYearly: item.stripePriceIdYearly,
          ...(item.sepaBands
            ? { sepaBands: item.sepaBands as unknown as Prisma.InputJsonValue }
            : {}),
          effectiveDate: new Date(`${input.effectiveDate}T00:00:00.000Z`),
          targetsCount: chosen.length,
          note: input.note ?? null,
          createdById: superAdminId,
          targets: {
            create: chosen.map((t) => ({
              tenantId: t.tenantId,
              tenantAddonId: t.tenantAddonId,
              oldPriceMonthly: t.currentMonthly,
              oldPriceYearly: t.currentYearly,
              billingCycle: t.cycle,
              billingMode: t.billingMode,
              viaStripe: t.viaStripe,
              noticeStatus: t.exempt ? 'not_needed' : 'pending',
            })),
          },
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          code: 'price_change_exists',
          message: `Ya hay un cambio de precio programado para ${item.name}: anúlalo antes de programar otro.`,
        });
      }
      throw err;
    }
    await this.superAdminAudit.record({
      superAdminId,
      action: 'admin.catalog.price_change_scheduled',
      targetType: targetTypeOf(item.kind),
      targetId: item.id,
      changes: {
        effectiveDate: input.effectiveDate,
        newPriceMonthly: item.newMonthly,
        newPriceYearly: item.newYearly,
        tenants: chosen.length,
        excluded: input.excludedTenantIds.length,
      },
    });
    // Los avisos salen ya (en segundo plano; la tarea diaria reintenta los que falten).
    void this.sendPendingNotices(change.id).catch((err: unknown) =>
      this.logger.warn(`[cambio de precio] avisos de ${change.id}: ${String(err)}`),
    );
    return this.toDto(change);
  }

  // ------------------------------------------------------------------ avisos

  /** Envía los avisos pendientes de un cambio (o de todos los programados). */
  async sendPendingNotices(changeId?: string): Promise<{ sent: number; failed: number }> {
    const changes = await this.admin.platformPriceChange.findMany({
      where: { status: 'scheduled', ...(changeId ? { id: changeId } : {}) },
    });
    const pricing = await platformPricing(this.admin);
    let sent = 0;
    let failed = 0;
    for (const change of changes) {
      const pending = await this.admin.platformPriceChangeTarget.findMany({
        where: { priceChangeId: change.id, noticeStatus: 'pending' },
      });
      for (const t of pending) {
        // Reserva el aviso (dos tareas a la vez no lo mandan dos veces).
        const claim = await this.admin.platformPriceChangeTarget.updateMany({
          where: { id: t.id, noticeStatus: 'pending' },
          data: { noticeStatus: 'sending' },
        });
        if (claim.count === 0) continue;
        const status = await this.notifyTarget(change, t, pricing).catch((err: unknown) => {
          this.logger.warn(`[cambio de precio] aviso a ${t.tenantId}: ${String(err)}`);
          return 'failed' as const;
        });
        await this.admin.platformPriceChangeTarget.update({
          where: { id: t.id },
          data: { noticeStatus: status, ...(status === 'sent' ? { notifiedAt: new Date() } : {}) },
        });
        if (status === 'sent') sent += 1;
        else failed += 1;
      }
      if (pending.length > 0 && !change.notifiedAt) {
        await this.admin.platformPriceChange.update({
          where: { id: change.id },
          data: { notifiedAt: new Date() },
        });
      }
    }
    return { sent, failed };
  }

  private async notifyTarget(
    change: {
      kind: string;
      itemName: string;
      newPriceMonthly: Prisma.Decimal;
      newPriceYearly: Prisma.Decimal | null;
      effectiveDate: Date;
      itemId: string;
    },
    t: {
      tenantId: string;
      tenantAddonId: string | null;
      oldPriceMonthly: Prisma.Decimal | null;
      oldPriceYearly: Prisma.Decimal | null;
      billingCycle: string | null;
      viaStripe: boolean;
    },
    pricing: PlatformPricing,
  ): Promise<'sent' | 'no_recipients' | 'failed'> {
    const tenant = await this.admin.tenant.findUnique({
      where: { id: t.tenantId },
      select: { name: true, billingEmail: true },
    });
    if (!tenant) return 'failed';
    if (change.kind === 'sepa_tiers') {
      return this.notifySepaTiersTarget(change, t, tenant, pricing);
    }
    const kind = change.kind === 'plan' ? 'plan' : 'addon';
    const yearly = kind === 'plan' && t.billingCycle === 'yearly' && change.newPriceYearly != null;
    let quantity = 1;
    let newPrice = yearly ? Number(change.newPriceYearly) : Number(change.newPriceMonthly);
    let oldPrice = yearly
      ? Number(t.oldPriceYearly ?? t.oldPriceMonthly ?? 0)
      : Number(t.oldPriceMonthly ?? 0);
    if (kind === 'addon') {
      const row = t.tenantAddonId
        ? await this.admin.tenantSubscriptionAddon.findUnique({
            where: { id: t.tenantAddonId },
            select: { quantity: true, addon: { select: { priceTiers: true } } },
          })
        : null;
      quantity = row?.quantity ?? 1;
      const unit = row
        ? addonUnitPrice(
            Number(change.newPriceMonthly),
            parseAddonPriceTiers(row.addon.priceTiers),
            quantity,
          )
        : Number(change.newPriceMonthly);
      newPrice = r2(unit * quantity);
      oldPrice = r2(oldPrice * quantity);
    }
    const message = priceChangeNoticeMessage({
      tenantName: tenant.name,
      kind,
      itemName: change.itemName,
      cycle: yearly ? 'yearly' : 'monthly',
      oldPrice,
      newPrice,
      quantity,
      includeVat: pricing.includeVat,
      effectiveDate: change.effectiveDate,
      viaStripe: t.viaStripe,
      link: `${this.webBaseUrl}/settings/saas-billing`,
    });
    // Aviso en su panel (lo ven todos los que gestionan la suscripción).
    await this.admin.notification
      .create({
        data: {
          tenantId: t.tenantId,
          type: 'billing.price_change',
          title: message.subject,
          body: `De ${oldPrice.toFixed(2).replace('.', ',')} € a ${newPrice
            .toFixed(2)
            .replace('.', ',')} € ${yearly ? 'al año' : 'al mes'}.`,
          link: '/settings/saas-billing',
        },
      })
      .catch(() => undefined);
    const to = await this.dunning.recipients(t.tenantId, tenant.billingEmail ?? null);
    if (to.length === 0) return 'no_recipients';
    let delivered = 0;
    for (const address of to) {
      try {
        const res = await this.email.sendRendered({
          to: address,
          kind: 'price_change',
          aboutTenantId: t.tenantId,
          ...message,
        });
        if (!res.suppressed) delivered += 1;
      } catch (err) {
        this.logger.warn(`[cambio de precio] correo a ${address}: ${String(err)}`);
      }
    }
    return delivered > 0 ? 'sent' : 'failed';
  }

  /** Aviso a una cuenta de que empezarán a aplicarse los tramos de domiciliación. */
  private async notifySepaTiersTarget(
    change: { effectiveDate: Date; itemId: string },
    t: { tenantId: string; oldPriceMonthly: Prisma.Decimal | null },
    tenant: { name: string; billingEmail: string | null },
    pricing: PlatformPricing,
  ): Promise<'sent' | 'no_recipients' | 'failed'> {
    const full = await this.admin.platformPriceChange.findFirst({
      where: { itemId: change.itemId, kind: 'sepa_tiers', effectiveDate: change.effectiveDate },
      orderBy: { createdAt: 'desc' },
      select: { sepaBands: true },
    });
    const bands = parseSepaMandateBands(full?.sepaBands);
    const [status, cat] = await Promise.all([
      this.sepaTiers.status(t.tenantId),
      this.sepaTiers.catalog(),
    ]);
    const group = status?.group ?? 'addon';
    const count = status?.count ?? 0;
    const note = sepaTiersNote({ group, bands, sepaPrice: status?.sepaPrice ?? cat.sepaPrice });
    const supplement = status ? sepaMandateTier(count, bands, group).amount : 0;
    const message = sepaTiersStartMessage({
      tenantName: tenant.name,
      effectiveDate: change.effectiveDate,
      count,
      supplement,
      note,
      includeVat: pricing.includeVat,
      link: `${this.webBaseUrl}/settings/saas-billing`,
    });
    await this.admin.notification
      .create({
        data: {
          tenantId: t.tenantId,
          type: 'billing.price_change',
          title: message.subject,
          body: note.replace(/^\* /, ''),
          link: '/settings/saas-billing',
        },
      })
      .catch(() => undefined);
    const to = await this.dunning.recipients(t.tenantId, tenant.billingEmail ?? null);
    if (to.length === 0) return 'no_recipients';
    let delivered = 0;
    for (const address of to) {
      try {
        const res = await this.email.sendRendered({
          to: address,
          kind: 'price_change',
          aboutTenantId: t.tenantId,
          ...message,
        });
        if (!res.suppressed) delivered += 1;
      } catch (err) {
        this.logger.warn(`[tramos SEPA] correo a ${address}: ${String(err)}`);
      }
    }
    return delivered > 0 ? 'sent' : 'failed';
  }

  // ------------------------------------------------------------------ anular

  async cancel(id: string, superAdminId: string): Promise<PriceChangeDto> {
    const done = await this.admin.platformPriceChange.updateMany({
      where: { id, status: 'scheduled' },
      data: { status: 'cancelled', cancelledAt: new Date() },
    });
    const change = await this.admin.platformPriceChange.findUnique({ where: { id } });
    if (!change) {
      throw new NotFoundException({
        code: 'price_change_not_found',
        message: 'Cambio no encontrado',
      });
    }
    if (done.count === 0) {
      throw new ConflictException({
        code: 'price_change_not_scheduled',
        message:
          change.status === 'applied'
            ? 'Este cambio ya se aplicó.'
            : 'Este cambio ya está anulado.',
      });
    }
    // Quien ya recibió el aviso, recibe también que se anula.
    const notified = await this.admin.platformPriceChangeTarget.findMany({
      where: { priceChangeId: id, noticeStatus: 'sent' },
      select: { tenantId: true },
    });
    for (const t of notified) {
      try {
        const tenant = await this.admin.tenant.findUnique({
          where: { id: t.tenantId },
          select: { name: true, billingEmail: true },
        });
        if (!tenant) continue;
        const message = priceChangeCancelledMessage({
          tenantName: tenant.name,
          kind: change.kind === 'plan' ? 'plan' : 'addon',
          ...(change.kind === 'sepa_tiers'
            ? { custom: 'los tramos de la domiciliación SEPA' }
            : {}),
          itemName: change.itemName,
          effectiveDate: change.effectiveDate,
          link: `${this.webBaseUrl}/settings/saas-billing`,
        });
        await this.admin.notification
          .create({
            data: {
              tenantId: t.tenantId,
              type: 'billing.price_change_cancelled',
              title: message.subject,
              body: 'Sigues con el precio que tienes.',
              link: '/settings/saas-billing',
            },
          })
          .catch(() => undefined);
        for (const address of await this.dunning.recipients(
          t.tenantId,
          tenant.billingEmail ?? null,
        )) {
          await this.email
            .sendRendered({
              to: address,
              kind: 'price_change',
              aboutTenantId: t.tenantId,
              ...message,
            })
            .catch(() => undefined);
        }
      } catch (err) {
        this.logger.warn(`[cambio de precio] aviso de anulación a ${t.tenantId}: ${String(err)}`);
      }
    }
    await this.superAdminAudit.record({
      superAdminId,
      action: 'admin.catalog.price_change_cancelled',
      targetType: targetTypeOf(change.kind),
      targetId: change.itemId,
      changes: { priceChangeId: id, effectiveDate: ymd(change.effectiveDate) },
    });
    return this.toDto(change);
  }

  // ------------------------------------------------------------------ aplicar

  /**
   * Aplica los cambios cuya fecha ha llegado (día de España). Idempotente: cada
   * cuenta se reserva antes de tocarla.
   */
  async applyDue(
    now = new Date(),
  ): Promise<{ changes: number; applied: number; skipped: number; stripeFailed: number }> {
    const today = todayInTimezone('Europe/Madrid', now);
    // Antes de aplicar, los avisos que faltaran.
    await this.sendPendingNotices().catch(() => undefined);
    const due = await this.admin.platformPriceChange.findMany({
      where: { status: 'scheduled', effectiveDate: { lte: today } },
      orderBy: { effectiveDate: 'asc' },
    });
    let applied = 0;
    let skipped = 0;
    let stripeFailed = 0;
    for (const change of due) {
      const r = await this.applyChange(change);
      applied += r.applied;
      skipped += r.skipped;
      stripeFailed += r.stripeFailed;
    }
    return { changes: due.length, applied, skipped, stripeFailed };
  }

  private async applyChange(change: {
    id: string;
    kind: string;
    itemId: string;
    itemName: string;
    sepaBands?: Prisma.JsonValue;
    newPriceMonthly: Prisma.Decimal;
    newPriceYearly: Prisma.Decimal | null;
    stripePriceId: string | null;
    stripePriceIdYearly: string | null;
  }): Promise<{ applied: number; skipped: number; stripeFailed: number }> {
    const extraUnits =
      change.kind === 'addon' &&
      !!(await this.admin.subscriptionAddon.findFirst({
        where: { id: change.itemId, slug: EXTRA_UNITS_ADDON_SLUG },
        select: { id: true },
      }));
    const targets = await this.admin.platformPriceChangeTarget.findMany({
      where: { priceChangeId: change.id, status: 'pending' },
    });
    let applied = 0;
    let skipped = 0;
    let stripeFailed = 0;
    for (const t of targets) {
      const claim = await this.admin.platformPriceChangeTarget.updateMany({
        where: { id: t.id, status: 'pending' },
        data: { status: 'applying' },
      });
      if (claim.count === 0) continue;
      try {
        const res = await this.applyTarget(change, t, extraUnits);
        await this.admin.platformPriceChangeTarget.update({
          where: { id: t.id },
          data: {
            status: res.skip ? 'skipped' : 'applied',
            skipReason: res.skip ?? null,
            appliedAt: res.skip ? null : new Date(),
            stripeStatus: res.stripe ?? null,
            stripeError: res.stripeError ?? null,
          },
        });
        if (res.skip) skipped += 1;
        else applied += 1;
        if (res.stripe === 'failed') stripeFailed += 1;
      } catch (err) {
        // Se vuelve a intentar mañana.
        this.logger.warn(`[cambio de precio] ${change.id} · ${t.tenantId}: ${String(err)}`);
        await this.admin.platformPriceChangeTarget.update({
          where: { id: t.id },
          data: { status: 'pending' },
        });
      }
    }
    const left = await this.admin.platformPriceChangeTarget.count({
      where: { priceChangeId: change.id, status: { in: ['pending', 'applying'] } },
    });
    if (left === 0) {
      await this.admin.platformPriceChange.update({
        where: { id: change.id },
        data: { status: 'applied', appliedAt: new Date() },
      });
      if (stripeFailed > 0) {
        await this.admin.superAdminNotification
          .create({
            data: {
              type: 'catalog.price_change_stripe_failed',
              title: `Cambio de precio de ${change.itemName}: ${stripeFailed} sin aplicar en Stripe`,
              body: 'El precio guardado ya es el nuevo, pero Stripe sigue cobrando el anterior en esas cuentas. Revísalo y pulsa «Reintentar en Stripe».',
              link: '/admin/plans',
            },
          })
          .catch(() => undefined);
      }
    }
    return { applied, skipped, stripeFailed };
  }

  private async applyTarget(
    change: {
      kind: string;
      itemId: string;
      sepaBands?: Prisma.JsonValue;
      newPriceMonthly: Prisma.Decimal;
      newPriceYearly: Prisma.Decimal | null;
      stripePriceId: string | null;
      stripePriceIdYearly: string | null;
    },
    t: { tenantId: string; tenantAddonId: string | null },
    extraUnits: boolean,
  ): Promise<{ skip?: string; stripe?: 'updated' | 'failed'; stripeError?: string }> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      t.tenantId,
      'cambiar el precio de una suscripción de Stripe',
    );
    const newMonthly = Number(change.newPriceMonthly);
    if (change.kind === 'sepa_tiers') {
      const ok = await this.sepaTiers.applyScheduled(
        t.tenantId,
        parseSepaMandateBands(change.sepaBands ?? null),
      );
      return ok ? {} : { skip: 'tenant_gone' };
    }
    if (change.kind === 'plan' || extraUnits) {
      const sub = await this.admin.tenantSubscription.findUnique({
        where: { tenantId: t.tenantId },
        include: { tenant: { select: { deletedAt: true, status: true } } },
      });
      if (!sub || sub.tenant.deletedAt || sub.tenant.status === 'cancelled') {
        return { skip: 'tenant_gone' };
      }
      if (change.kind === 'plan' && sub.planId !== change.itemId) return { skip: 'plan_changed' };
      if (sub.billingMode === 'stripe' && sub.stripeSubscriptionId && !extraUnits) {
        assertRecoveryStripeSubscriptionWriteAllowed('cambiar el precio del plan en Stripe');
      }
      // Solo las columnas del precio congelado: el disparador no se dispara (no cambia el plan).
      await this.admin.tenantSubscription.update({
        where: { tenantId: t.tenantId },
        data: extraUnits
          ? { extraUnitPrice: newMonthly }
          : {
              planPriceMonthly: newMonthly,
              ...(change.newPriceYearly != null
                ? { planPriceYearly: Number(change.newPriceYearly) }
                : {}),
            },
      });
      if (extraUnits) {
        // La fila del extra interno lleva el mismo precio (la usa Stripe y la ficha).
        await this.admin.tenantSubscriptionAddon.updateMany({
          where: { tenantId: t.tenantId, addon: { slug: EXTRA_UNITS_ADDON_SLUG } },
          data: { priceMonthly: newMonthly },
        });
      }
      if (sub.billingMode === 'stripe' && sub.stripeSubscriptionId && !extraUnits) {
        return this.swapStripePlanPrice(
          sub.stripeSubscriptionId,
          change,
          sub.billingCycle === 'yearly',
        );
      }
      return {};
    }
    // Extra contratado.
    const row = t.tenantAddonId
      ? await this.admin.tenantSubscriptionAddon.findUnique({
          where: { id: t.tenantAddonId },
          include: {
            addon: { select: { priceTiers: true } },
            tenant: { select: { deletedAt: true } },
          },
        })
      : null;
    if (!row || row.suspendedAt || row.cancelledAt || row.addonId !== change.itemId) {
      return { skip: 'addon_gone' };
    }
    if (row.tenant.deletedAt) return { skip: 'tenant_gone' };
    const unit = addonUnitPrice(
      newMonthly,
      parseAddonPriceTiers(row.addon.priceTiers),
      row.quantity,
    );
    if (row.billingMode === 'stripe' && row.stripeSubscriptionItemId) {
      assertRecoveryStripeSubscriptionWriteAllowed('cambiar el precio de un extra en Stripe');
    }
    await this.admin.tenantSubscriptionAddon.update({
      where: { id: row.id },
      data: { priceMonthly: unit },
    });
    if (row.billingMode === 'stripe' && row.stripeSubscriptionItemId) {
      if (!change.stripePriceId || !this.stripeGateway.isConfigured()) {
        return {
          stripe: 'failed',
          stripeError: change.stripePriceId
            ? 'Stripe no está configurado'
            : 'El extra no tiene Price en Stripe',
        };
      }
      try {
        await this.stripeGateway
          .getClient()
          .subscriptionItems.update(row.stripeSubscriptionItemId, {
            price: change.stripePriceId,
            proration_behavior: 'none',
          });
        return { stripe: 'updated' };
      } catch (err) {
        return { stripe: 'failed', stripeError: (err as Error).message.slice(0, 300) };
      }
    }
    return {};
  }

  /**
   * Cambia en Stripe el precio de la línea del plan, sin prorrateo: lo que ya
   * pagó no cambia y el precio nuevo se cobra desde la siguiente renovación.
   */
  private async swapStripePlanPrice(
    stripeSubscriptionId: string,
    change: {
      newPriceMonthly: Prisma.Decimal;
      newPriceYearly: Prisma.Decimal | null;
      stripePriceId: string | null;
      stripePriceIdYearly: string | null;
    },
    yearly: boolean,
  ): Promise<{ stripe: 'updated' | 'failed'; stripeError?: string }> {
    assertRecoveryStripeSubscriptionWriteAllowed('cambiar el precio de la suscripción en Stripe');
    if (!this.stripeGateway.isConfigured()) {
      return { stripe: 'failed', stripeError: 'Stripe no está configurado' };
    }
    const stripe = this.stripeGateway.getClient();
    try {
      const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId);
      const addonPrices = new Set(
        (
          await this.admin.subscriptionAddon.findMany({
            where: { stripePriceId: { not: null } },
            select: { stripePriceId: true },
          })
        ).map((a) => a.stripePriceId as string),
      );
      const item =
        sub.items.data.find(
          (i) => i.metadata?.kind !== 'addon' && !(i.price?.id && addonPrices.has(i.price.id)),
        ) ?? sub.items.data[0];
      if (!item)
        return { stripe: 'failed', stripeError: 'La suscripción de Stripe no tiene líneas' };
      const priceId = yearly ? change.stripePriceIdYearly : change.stripePriceId;
      const amount = yearly ? Number(change.newPriceYearly ?? 0) : Number(change.newPriceMonthly);
      const product =
        typeof item.price?.product === 'string' ? item.price.product : item.price?.product?.id;
      if (!priceId && !product) {
        return {
          stripe: 'failed',
          stripeError: 'No se sabe a qué producto de Stripe pertenece la línea',
        };
      }
      await stripe.subscriptions.update(stripeSubscriptionId, {
        items: [
          priceId
            ? { id: item.id, price: priceId }
            : {
                id: item.id,
                price_data: {
                  currency: 'eur',
                  product: product as string,
                  unit_amount: Math.round(amount * 100),
                  recurring: { interval: yearly ? 'year' : 'month' },
                },
              },
        ],
        proration_behavior: 'none',
      });
      return { stripe: 'updated' };
    } catch (err) {
      return { stripe: 'failed', stripeError: (err as Error).message.slice(0, 300) };
    }
  }

  /** Vuelve a intentar en Stripe las cuentas de un cambio aplicado que fallaron. */
  async retryStripe(id: string, superAdminId: string): Promise<PriceChangeDetailDto> {
    assertRecoveryStripeSubscriptionWriteAllowed('reintentar el cambio de precio en Stripe');
    const change = await this.admin.platformPriceChange.findUnique({ where: { id } });
    if (!change) {
      throw new NotFoundException({
        code: 'price_change_not_found',
        message: 'Cambio no encontrado',
      });
    }
    const failed = await this.admin.platformPriceChangeTarget.findMany({
      where: { priceChangeId: id, stripeStatus: 'failed' },
    });
    for (const t of failed) {
      let res: { stripe?: 'updated' | 'failed'; stripeError?: string } = {};
      if (change.kind === 'plan') {
        const sub = await this.admin.tenantSubscription.findUnique({
          where: { tenantId: t.tenantId },
        });
        if (sub?.stripeSubscriptionId && sub.planId === change.itemId) {
          res = await this.swapStripePlanPrice(
            sub.stripeSubscriptionId,
            change,
            sub.billingCycle === 'yearly',
          );
        }
      } else if (t.tenantAddonId) {
        const row = await this.admin.tenantSubscriptionAddon.findUnique({
          where: { id: t.tenantAddonId },
        });
        if (
          row?.stripeSubscriptionItemId &&
          change.stripePriceId &&
          this.stripeGateway.isConfigured()
        ) {
          try {
            await this.stripeGateway
              .getClient()
              .subscriptionItems.update(row.stripeSubscriptionItemId, {
                price: change.stripePriceId,
                proration_behavior: 'none',
              });
            res = { stripe: 'updated' };
          } catch (err) {
            res = { stripe: 'failed', stripeError: (err as Error).message.slice(0, 300) };
          }
        }
      }
      if (res.stripe) {
        await this.admin.platformPriceChangeTarget.update({
          where: { id: t.id },
          data: { stripeStatus: res.stripe, stripeError: res.stripeError ?? null },
        });
      }
    }
    await this.superAdminAudit.record({
      superAdminId,
      action: 'admin.catalog.price_change_stripe_retry',
      targetType: targetTypeOf(change.kind),
      targetId: change.itemId,
      changes: { priceChangeId: id, retried: failed.length },
    });
    return this.detail(id);
  }

  // ------------------------------------------------------------------ lectura

  async list(kind?: PriceChangeKind, itemId?: string): Promise<PriceChangeDto[]> {
    const rows = await this.admin.platformPriceChange.findMany({
      where: { ...(kind ? { kind } : {}), ...(itemId ? { itemId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return Promise.all(rows.map((r) => this.toDto(r)));
  }

  async detail(id: string): Promise<PriceChangeDetailDto> {
    const change = await this.admin.platformPriceChange.findUnique({ where: { id } });
    if (!change) {
      throw new NotFoundException({
        code: 'price_change_not_found',
        message: 'Cambio no encontrado',
      });
    }
    const targets = await this.admin.platformPriceChangeTarget.findMany({
      where: { priceChangeId: id },
      orderBy: { createdAt: 'asc' },
    });
    const names = new Map(
      (
        await this.admin.tenant.findMany({
          where: { id: { in: targets.map((t) => t.tenantId) } },
          select: { id: true, name: true },
        })
      ).map((t) => [t.id, t.name]),
    );
    const dtos: PriceChangeTargetDto[] = targets.map((t) => ({
      id: t.id,
      tenantId: t.tenantId,
      tenantName: names.get(t.tenantId) ?? '—',
      oldPriceMonthly: numOrNull(t.oldPriceMonthly),
      oldPriceYearly: numOrNull(t.oldPriceYearly),
      billingCycle: t.billingCycle,
      billingMode: t.billingMode,
      viaStripe: t.viaStripe,
      noticeStatus: t.noticeStatus,
      notifiedAt: t.notifiedAt?.toISOString() ?? null,
      status: t.status,
      skipReason: t.skipReason,
      appliedAt: t.appliedAt?.toISOString() ?? null,
      stripeStatus: t.stripeStatus,
      stripeError: t.stripeError,
    }));
    return { ...(await this.toDto(change)), targets: dtos };
  }

  private async toDto(row: {
    id: string;
    kind: string;
    itemId: string;
    itemName: string;
    newPriceMonthly: Prisma.Decimal;
    newPriceYearly: Prisma.Decimal | null;
    effectiveDate: Date;
    status: string;
    targetsCount: number;
    note: string | null;
    createdAt: Date;
    notifiedAt: Date | null;
    appliedAt: Date | null;
    cancelledAt: Date | null;
  }): Promise<PriceChangeDto> {
    const counts = await this.admin.platformPriceChangeTarget.groupBy({
      by: ['noticeStatus', 'status', 'stripeStatus'],
      where: { priceChangeId: row.id },
      _count: { _all: true },
    });
    const sum = (f: (c: (typeof counts)[number]) => boolean) =>
      counts.filter(f).reduce((s, c) => s + c._count._all, 0);
    return {
      id: row.id,
      kind: row.kind === 'addon' ? 'addon' : row.kind === 'sepa_tiers' ? 'sepa_tiers' : 'plan',
      itemId: row.itemId,
      itemName: row.itemName,
      newPriceMonthly: Number(row.newPriceMonthly),
      newPriceYearly: numOrNull(row.newPriceYearly),
      effectiveDate: ymd(row.effectiveDate),
      status: row.status as PriceChangeDto['status'],
      targetsCount: row.targetsCount,
      notices: {
        sent: sum((c) => c.noticeStatus === 'sent'),
        noRecipients: sum((c) => c.noticeStatus === 'no_recipients'),
        failed: sum((c) => c.noticeStatus === 'failed'),
        pending: sum((c) => c.noticeStatus === 'pending' || c.noticeStatus === 'sending'),
      },
      result: {
        applied: sum((c) => c.status === 'applied'),
        skipped: sum((c) => c.status === 'skipped'),
        stripeFailed: sum((c) => c.stripeStatus === 'failed'),
      },
      note: row.note,
      createdAt: row.createdAt.toISOString(),
      notifiedAt: row.notifiedAt?.toISOString() ?? null,
      appliedAt: row.appliedAt?.toISOString() ?? null,
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
    };
  }
}
