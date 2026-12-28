import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@storageos/database';
import {
  revenueCommission,
  SALES_RECOVERY_COMMISSION_FACTOR,
  saleTierExtra,
  SalesSaleTierSchema,
  salesMonth,
  type SalesSaleTier,
  type CreateSalesCommissionItemInput,
  type CreateSalesSettlementInput,
  type RequestSalesConceptInput,
  type SalesAddonClaimDto,
  type SalesCommissionItemDto,
  type SalesCommissionKind,
  type SalesCommissionPlanDto,
  type SalesCommissionsDto,
  type SalesCommissionStatus,
  type SalesRecoveryStatsDto,
  type SalesSettlementDto,
  type SalesTargetDto,
  type UpdateSalesCommissionPlanInput,
  type UpsertSalesCommissionConceptInput,
  type UpsertSalesTargetInput,
} from '@storageos/shared';

import { loadPuppeteer } from '../../../common/puppeteer';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { settingsDiff } from '../admin-audit-snapshots';
import { SuperAdminAuditService } from '../super-admin-audit.service';

import {
  commissionBase,
  parseSplit,
  scaleSplit,
  splitPaymentForCommission,
  type SplitAddon,
} from './commission-split';
import {
  addMonths,
  DAY,
  madridToday,
  monthNameEs,
  monthOf,
  monthRange,
  round2,
} from './sales-common';
import { SalesNotifyService } from './sales-notify.service';
import { renderSettlementReceipt } from './settlement-receipt';

/** Cobros de hace más de esto no generan comisión nueva (sí se ajustan si se devuelven). */
const NEW_ITEM_WINDOW_DAYS = 60;
/** Se revisan devoluciones de cobros de hasta este tiempo atrás. */
const RECHECK_DAYS = 400;
/** Cobros que cuentan: también los devueltos (cuenta lo que queda). */
const PAID_STATUSES = ['paid', 'partially_refunded', 'refunded'];

type Db = Prisma.TransactionClient;

/** Lo que queda de un pago tras lo devuelto. */
const netOf = (p: { amount: Prisma.Decimal; refundedAmount: Prisma.Decimal | null }): number =>
  Number(p.amount) - Number(p.refundedAmount ?? 0);

const money = (n: number) =>
  n.toLocaleString('es-ES', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2 });

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/** Partida de un fijo (venta, extra o recuperación) que se puede retirar o devolver. */
interface FixedItem {
  id: string;
  repId: string;
  tenantId: string | null;
  description: string;
  amount: Prisma.Decimal;
  status: string;
  settlementId: string | null;
}

interface AssignmentWindow {
  repId: string;
  startedAt: Date;
  endedAt: Date | null;
}

/** Tramos guardados (o ninguno si no tienen la forma esperada). */
function parseTiers(value: unknown): SalesSaleTier[] {
  const parsed = SalesSaleTierSchema.array().safeParse(value ?? []);
  return parsed.success ? parsed.data : [];
}

const repAt = (assignments: AssignmentWindow[], at: Date): string | null =>
  assignments.find(
    (a) =>
      a.startedAt.getTime() <= at.getTime() && (!a.endedAt || a.endedAt.getTime() > at.getTime()),
  )?.repId ?? null;

/**
 * Comisiones de los comerciales: % de lo que pagan sus clientes (sin IVA y sin
 * lo devuelto), fijo por venta, fijo por extra aprobado y conceptos propios. Los
 * extras que contrata un cliente después de la venta solo cuentan si la
 * dirección los aprueba. Todo se recalcula con cada cobro y devolución, y se
 * cierra en liquidaciones mensuales.
 */
@Injectable()
export class SalesCommissionsService {
  private readonly logger = new Logger(SalesCommissionsService.name);

  constructor(
    private readonly admin: PrismaAdminService,
    private readonly notify: SalesNotifyService,
    private readonly audit: SuperAdminAuditService,
  ) {}

  /**
   * Una sola operación a la vez sobre las comisiones de un cliente: la tarea
   * horaria, «Recalcular», anular un pago y decidir un extra leen las partidas
   * y anotan la diferencia, y a la vez la anotarían dos veces.
   */
  private async withTenantLock<T>(tenantId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
    return this.admin.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sales-commissions:${tenantId}`}, 0))`;
        return fn(tx);
      },
      { maxWait: 15_000, timeout: 60_000 },
    );
  }

  // ----------------------------------------------------------------- plan

  async getPlan(repId: string): Promise<SalesCommissionPlanDto> {
    const [plan, concepts] = await Promise.all([
      this.admin.salesCommissionPlan.findUnique({ where: { repId } }),
      this.admin.salesCommissionConcept.findMany({
        where: { repId },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      }),
    ]);
    return {
      revenuePct: Number(plan?.revenuePct ?? 0),
      revenueMonths: plan?.revenueMonths ?? null,
      perSaleAmount: Number(plan?.perSaleAmount ?? 0),
      perAddonAmount: Number(plan?.perAddonAmount ?? 0),
      notes: plan?.notes ?? null,
      guaranteeMonths: plan?.guaranteeMonths ?? null,
      saleTiers: parseTiers(plan?.saleTiers),
      targetBonus: Number(plan?.targetBonus ?? 0),
      concepts: concepts.map((c) => ({
        id: c.id,
        name: c.name,
        amount: Number(c.amount),
        isActive: c.isActive,
      })),
      updatedAt: plan?.updatedAt.toISOString() ?? null,
    };
  }

  async updatePlan(
    repId: string,
    input: UpdateSalesCommissionPlanInput,
    byId: string,
  ): Promise<SalesCommissionPlanDto> {
    await this.assertRep(repId);
    const previous = await this.admin.salesCommissionPlan.findUnique({ where: { repId } });
    const data = {
      revenuePct: input.revenuePct,
      revenueMonths: input.revenueMonths,
      perSaleAmount: input.perSaleAmount,
      perAddonAmount: input.perAddonAmount,
      notes: input.notes ?? null,
      ...(input.guaranteeMonths !== undefined ? { guaranteeMonths: input.guaranteeMonths } : {}),
      ...(input.saleTiers !== undefined
        ? {
            saleTiers: [...input.saleTiers].sort(
              (a, b) => a.fromSales - b.fromSales,
            ) as unknown as Prisma.InputJsonValue,
          }
        : {}),
      ...(input.targetBonus !== undefined ? { targetBonus: input.targetBonus } : {}),
      updatedById: byId,
    };
    await this.admin.salesCommissionPlan.upsert({
      where: { repId },
      create: { repId, ...data },
      update: data,
    });
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.commission_plan_updated',
      targetType: 'super_admin',
      targetId: repId,
      changes: {
        ...input,
        changed: settingsDiff(
          planFields(previous),
          planFields(await this.admin.salesCommissionPlan.findUnique({ where: { repId } })),
        ),
      },
    });
    return this.getPlan(repId);
  }

  async upsertConcept(
    repId: string,
    conceptId: string | null,
    input: UpsertSalesCommissionConceptInput,
    byId: string,
  ): Promise<SalesCommissionPlanDto> {
    await this.assertRep(repId);
    const previous = conceptId
      ? await this.admin.salesCommissionConcept.findFirst({
          where: { id: conceptId, repId },
          select: { name: true, amount: true, isActive: true },
        })
      : null;
    if (conceptId) {
      const { count } = await this.admin.salesCommissionConcept.updateMany({
        where: { id: conceptId, repId },
        data: { name: input.name, amount: input.amount, isActive: input.isActive },
      });
      if (count === 0) {
        throw new NotFoundException({
          code: 'concept_not_found',
          message: 'Concepto no encontrado',
        });
      }
    } else {
      await this.admin.salesCommissionConcept.create({
        data: { repId, name: input.name, amount: input.amount, isActive: input.isActive },
      });
    }
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.commission_concept_saved',
      targetType: 'super_admin',
      targetId: repId,
      changes: {
        name: input.name,
        amount: input.amount,
        isActive: input.isActive,
        ...(previous ? { previous: { ...previous, amount: Number(previous.amount) } } : {}),
      },
    });
    return this.getPlan(repId);
  }

  async deleteConcept(
    repId: string,
    conceptId: string,
    byId: string,
  ): Promise<SalesCommissionPlanDto> {
    await this.assertRep(repId);
    const concept = await this.admin.salesCommissionConcept.findFirst({
      where: { id: conceptId, repId },
      select: { id: true },
    });
    if (!concept) {
      throw new NotFoundException({ code: 'concept_not_found', message: 'Concepto no encontrado' });
    }
    const used = await this.admin.salesCommissionItem.count({ where: { conceptId, repId } });
    if (used > 0) {
      // Ya se ha usado: se desactiva para conservar el historial.
      await this.admin.salesCommissionConcept.updateMany({
        where: { id: conceptId, repId },
        data: { isActive: false },
      });
    } else {
      await this.admin.salesCommissionConcept.deleteMany({ where: { id: conceptId, repId } });
    }
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.commission_concept_deleted',
      targetType: 'super_admin',
      targetId: repId,
      changes: { conceptId },
    });
    return this.getPlan(repId);
  }

  private async assertRep(repId: string): Promise<void> {
    const rep = await this.admin.superAdmin.findFirst({
      where: { id: repId, role: 'sales' },
      select: { id: true },
    });
    if (!rep)
      throw new NotFoundException({ code: 'rep_not_found', message: 'Comercial no encontrado' });
  }

  // ------------------------------------------------- extras de sus clientes

  /**
   * Cada extra que tiene un cliente de un comercial queda registrado: si lo
   * contrató antes de su primer pago (o antes de que el comercial llevara la
   * cuenta) es parte de la venta; si no, espera a que la dirección lo apruebe.
   */
  async syncClaims(now = new Date()): Promise<number> {
    const tenants = await this.admin.tenant.findMany({
      where: { salesRepId: { not: null }, deletedAt: null },
      select: { id: true, name: true, salesRepId: true },
    });
    if (tenants.length === 0) return 0;
    let created = 0;
    for (let i = 0; i < tenants.length; i += 200) {
      const chunk = tenants.slice(i, i + 200);
      const ids = chunk.map((t) => t.id);
      const [all, claimed, firstPaid, openAssignments] = await Promise.all([
        this.admin.tenantSubscriptionAddon.findMany({
          // Los de la plataforma (trasteros de más) son cuota del plan.
          where: { tenantId: { in: ids }, addon: { isSystem: false } },
          select: {
            id: true,
            tenantId: true,
            addonId: true,
            createdAt: true,
            addon: { select: { name: true } },
          },
        }),
        this.admin.salesAddonClaim.findMany({
          where: { tenantId: { in: ids } },
          select: { tenantAddonId: true, tenantId: true, addonId: true },
        }),
        this.firstPaidByTenant(ids),
        this.admin.salesAssignment.findMany({
          where: { tenantId: { in: ids }, endedAt: null },
          select: { tenantId: true, startedAt: true },
        }),
      ]);
      // Una reclamación por extra y cliente: cancelarlo y volver a contratarlo
      // (fila nueva) no genera otra.
      const seen = new Set(claimed.map((c) => c.tenantAddonId));
      const seenAddon = new Set(claimed.map((c) => `${c.tenantId}:${c.addonId}`));
      const assigned = all.filter(
        (ta) => !seen.has(ta.id) && !seenAddon.has(`${ta.tenantId}:${ta.addonId}`),
      );
      if (assigned.length === 0) continue;
      const assignedSince = new Map(openAssignments.map((a) => [a.tenantId!, a.startedAt]));
      const tenantById = new Map(chunk.map((t) => [t.id, t]));
      for (const ta of assigned) {
        const tenant = tenantById.get(ta.tenantId);
        if (!tenant?.salesRepId) continue;
        const paidAt = firstPaid.get(ta.tenantId) ?? null;
        const since = assignedSince.get(ta.tenantId) ?? null;
        const partOfSale =
          !paidAt ||
          ta.createdAt.getTime() <= paidAt.getTime() ||
          (since !== null && ta.createdAt.getTime() < since.getTime());
        const offerId = await this.offerWithAddon(
          tenant.salesRepId,
          ta.tenantId,
          ta.addonId,
          ta.createdAt,
        );
        try {
          await this.admin.salesAddonClaim.create({
            data: {
              tenantId: ta.tenantId,
              tenantAddonId: ta.id,
              addonId: ta.addonId,
              repId: tenant.salesRepId,
              status: partOfSale ? 'approved' : 'pending',
              partOfSale,
              offerId,
              ...(partOfSale
                ? { decidedAt: now, decisionNote: 'Contratado con la venta: cuenta sin aprobación' }
                : {}),
            },
          });
          created += 1;
        } catch (err) {
          if (isUniqueViolation(err)) continue;
          throw err;
        }
        if (!partOfSale) {
          await this.notify.team({
            type: 'sales.addon_claim',
            title: `${tenant.name} ha contratado ${ta.addon.name}`,
            body: 'Es cliente de un comercial: decide si cuenta para su comisión.',
            link: '/admin/sales-team/pending',
          });
          await this.notify.rep(tenant.salesRepId, {
            type: 'sales.claim_pending',
            title: `${tenant.name} ha contratado ${ta.addon.name}`,
            body: 'La dirección decidirá si cuenta para tu comisión. Si lo vendiste tú, explícalo en «Mis resultados».',
            link: '/admin/sales/results?tab=claims',
          });
        }
      }
    }
    return created;
  }

  /** La propuesta del comercial que incluía ese extra y seguía en vigor al contratarlo. */
  private async offerWithAddon(
    repId: string,
    tenantId: string,
    addonId: string,
    at: Date,
  ): Promise<string | null> {
    const offers = await this.admin.platformQuoteOffer.findMany({
      where: {
        superAdminId: repId,
        tenantId,
        createdAt: { lte: at },
        OR: [{ expiresAt: null }, { expiresAt: { gte: at } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true, addons: true },
    });
    const hit = offers.find(
      (o) =>
        Array.isArray(o.addons) &&
        (o.addons as { addonId?: string }[]).some((a) => a?.addonId === addonId),
    );
    return hit?.id ?? null;
  }

  async claims(filter: { repId?: string; status?: string }): Promise<SalesAddonClaimDto[]> {
    const rows = await this.admin.salesAddonClaim.findMany({
      where: {
        ...(filter.repId ? { repId: filter.repId } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: 300,
      include: {
        tenant: { select: { name: true } },
        addon: { select: { name: true } },
        rep: { select: { fullName: true } },
      },
    });
    const assignments = rows.length
      ? await this.admin.tenantSubscriptionAddon.findMany({
          where: { id: { in: rows.map((r) => r.tenantAddonId) } },
          select: { id: true, priceMonthly: true, quantity: true, createdAt: true },
        })
      : [];
    const byId = new Map(assignments.map((a) => [a.id, a]));
    return rows.map((r) => {
      const ta = byId.get(r.tenantAddonId);
      return {
        id: r.id,
        tenantId: r.tenantId,
        tenantName: r.tenant.name,
        addonId: r.addonId,
        addonName: r.addon.name,
        monthly: ta ? round2(Number(ta.priceMonthly) * ta.quantity) : 0,
        repId: r.repId,
        repName: r.rep.fullName,
        status: r.status as SalesCommissionStatus,
        partOfSale: r.partOfSale,
        repNote: r.repNote,
        fromOffer: !!r.offerId,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        decisionNote: r.decisionNote,
        assignedAt: ta?.createdAt.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async setClaimNote(repId: string, claimId: string, note: string): Promise<SalesAddonClaimDto[]> {
    const { count } = await this.admin.salesAddonClaim.updateMany({
      where: { id: claimId, repId, status: 'pending' },
      data: { repNote: note.trim() || null },
    });
    if (count === 0) {
      throw new NotFoundException({
        code: 'claim_not_found',
        message: 'Solo se puede explicar un extra pendiente de aprobar',
      });
    }
    return this.claims({ repId });
  }

  async decideClaim(
    claimId: string,
    approve: boolean,
    note: string | undefined,
    byId: string,
  ): Promise<SalesAddonClaimDto> {
    const claim = await this.admin.salesAddonClaim.findUnique({
      where: { id: claimId },
      include: { tenant: { select: { name: true } }, addon: { select: { name: true } } },
    });
    if (!claim)
      throw new NotFoundException({ code: 'claim_not_found', message: 'Extra no encontrado' });
    const wanted = approve ? 'approved' : 'rejected';
    if (claim.status === wanted) {
      const [same] = (await this.claims({ repId: claim.repId })).filter((c) => c.id === claimId);
      return same!;
    }
    const now = new Date();
    const changed = await this.withTenantLock(claim.tenantId, async (tx) => {
      const { count } = await tx.salesAddonClaim.updateMany({
        where: { id: claimId, status: { not: wanted } },
        data: {
          status: wanted,
          decidedById: byId,
          decidedAt: now,
          decisionNote: note?.trim() || null,
        },
      });
      if (count === 0) return false;
      await this.syncClaimFixed(tx, claim, approve, byId, now);
      return true;
    });
    if (!changed) {
      // Otra petición igual ha llegado antes.
      const [same] = (await this.claims({ repId: claim.repId })).filter((c) => c.id === claimId);
      return same!;
    }
    await this.audit.record({
      superAdminId: byId,
      action: approve ? 'admin.sales.addon_claim_approved' : 'admin.sales.addon_claim_rejected',
      targetType: 'tenant',
      targetId: claim.tenantId,
      targetTenantId: claim.tenantId,
      changes: { claimId, addon: claim.addon.name, note: note ?? null },
    });
    await this.notify.rep(claim.repId, {
      type: 'sales.claim_decided',
      title: approve
        ? `${claim.addon.name} de ${claim.tenant.name} cuenta para tu comisión`
        : `${claim.addon.name} de ${claim.tenant.name} no cuenta para tu comisión`,
      body: note?.trim() || null,
      link: '/admin/sales/results?tab=claims',
    });
    // Los cobros de ese cliente se recalculan con la decisión.
    await this.computeTenant(claim.tenantId, now);
    const [dto] = await this.claims({ repId: claim.repId }).then((list) =>
      list.filter((c) => c.id === claimId),
    );
    return dto!;
  }

  /**
   * Deja el fijo de un extra en lo que toca según la decisión: si la partida aún
   * no se ha liquidado se aprueba o se rechaza ella misma; si ya se pagó, la
   * diferencia va en un ajuste (descuento o reintegro).
   */
  private async syncClaimFixed(
    db: Db,
    claim: { id: string; repId: string; tenantId: string; addonId: string; partOfSale: boolean },
    approve: boolean,
    byId: string | null,
    now: Date,
    rejectedReason = 'Extra no aprobado',
  ): Promise<void> {
    if (claim.partOfSale) return;
    const addonName =
      (
        await db.subscriptionAddon.findUnique({
          where: { id: claim.addonId },
          select: { name: true },
        })
      )?.name ?? 'extra';
    const original = await db.salesCommissionItem.findFirst({
      where: { claimId: claim.id, kind: 'addon_sale' },
    });
    if (!original) {
      if (!approve) return;
      // Decisión 18: el fijo de un extra se gana con su primer cobro, no al
      // asignarlo. Sin cobro todavía, lo crea `computeTenant` cuando llegue.
      if (!(await this.addonFirstChargedAt(db, claim.tenantId, claim.addonId))) return;
      await this.createAddonFixed(db, claim, addonName, byId, now);
      return;
    }
    if (!original.settlementId) {
      const { count } = await db.salesCommissionItem.updateMany({
        where: { id: original.id, settlementId: null },
        data: {
          status: approve ? 'approved' : 'rejected',
          decidedById: byId,
          decidedAt: now,
          decisionNote: approve ? null : rejectedReason,
        },
      });
      // Si se acaba de liquidar, la diferencia va en un ajuste.
      if (count > 0) return;
    }
    const paid = await db.salesCommissionItem.aggregate({
      where: { claimId: claim.id, status: 'approved' },
      _sum: { amount: true },
    });
    const target = approve ? Number(original.amount) : 0;
    const delta = round2(target - Number(paid._sum.amount ?? 0));
    if (Math.abs(delta) < 0.01) return;
    await db.salesCommissionItem.create({
      data: {
        repId: original.repId,
        tenantId: original.tenantId,
        kind: 'adjustment',
        claimId: claim.id,
        description: `${delta < 0 ? 'Descuento' : 'Reintegro'}: ${original.description}`,
        month: salesMonth(now),
        amount: delta,
        status: 'approved',
        decidedById: byId,
        decidedAt: now,
        decisionNote: delta < 0 ? rejectedReason : null,
      },
    });
  }

  /** Partida del fijo por un extra aprobado (una por reclamación). */
  private async createAddonFixed(
    db: Db,
    claim: { id: string; repId: string; tenantId: string; addonId: string },
    addonName: string,
    byId: string | null,
    now: Date,
  ): Promise<boolean> {
    const plan = await db.salesCommissionPlan.findUnique({
      where: { repId: claim.repId },
    });
    const fixed = Number(plan?.perAddonAmount ?? 0);
    if (!(fixed > 0)) return false;
    const { count } = await db.salesCommissionItem.createMany({
      data: {
        repId: claim.repId,
        tenantId: claim.tenantId,
        kind: 'addon_sale',
        claimId: claim.id,
        addonId: claim.addonId,
        description: `Extra vendido: ${addonName}`,
        month: salesMonth(now),
        amount: fixed,
        status: 'approved',
        decidedById: byId,
        decidedAt: now,
      },
      skipDuplicates: true,
    });
    return count > 0;
  }

  /**
   * Primer cobro de un extra (decisión 18): el primer pago del tenant en el
   * que entra ese extra según el mismo reparto que usan las comisiones (cobro
   * del extra a solas, su línea en la factura o su parte de la cuota). Un pago
   * devuelto entero no cuenta, salvo que se pidan también los perdidos.
   */
  private async addonFirstChargedAt(
    db: Db,
    tenantId: string,
    addonId: string,
    lost: 'none' | 'refunded' | 'voided' = 'none',
  ): Promise<Date | null> {
    const statuses = lost === 'voided' ? [...PAID_STATUSES, 'voided'] : PAID_STATUSES;
    const [ta, payments, settings] = await Promise.all([
      db.tenantSubscriptionAddon.findMany({
        where: { tenantId },
        select: {
          addonId: true,
          priceMonthly: true,
          quantity: true,
          billingMode: true,
          createdAt: true,
          addon: { select: { name: true, isSystem: true } },
        },
      }),
      db.tenantSubscriptionPayment.findMany({
        where: { tenantId, status: { in: statuses }, amount: { gt: 0 } },
        orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
        include: { invoice: { select: { taxRate: true, lines: true } } },
      }),
      db.platformBillingSettings.findFirst({ select: { taxRate: true } }),
    ]);
    const own = ta.find((a) => a.addonId === addonId);
    if (!own) return null;
    const sub = await db.tenantSubscription.findUnique({
      where: { tenantId },
      select: { plan: { select: { priceMonthly: true } } },
    });
    for (const p of payments) {
      if (lost === 'none' && netOf(p) <= 0.005) continue;
      const paidAt = p.paidAt ?? p.createdAt;
      if (paidAt.getTime() < own.createdAt.getTime()) continue;
      const split = splitPaymentForCommission({
        gross: Number(p.amount),
        refunded: 0,
        taxRate: p.invoice ? Number(p.invoice.taxRate) : Number(settings?.taxRate ?? 21),
        provider: p.provider,
        description: p.description,
        lines: (p.invoice?.lines ?? []).map((l) => ({
          kind: l.kind,
          description: l.description,
          total: Number(l.total),
        })),
        planMonthly: Number(sub?.plan.priceMonthly ?? 0),
        addons: ta
          .filter((a) => a.addon.isSystem || a.createdAt.getTime() <= paidAt.getTime())
          .map(
            (a): SplitAddon => ({
              addonId: a.addonId,
              name: a.addon.name,
              monthly: Number(a.priceMonthly) * a.quantity,
              billingMode: a.billingMode,
            }),
          ),
      });
      if (split.addons.some((a) => a.addonId === addonId && a.net > 0.005)) return paidAt;
    }
    return null;
  }

  /**
   * Deja un fijo (la venta o la recuperación de un cliente) en lo que toca: si
   * aún no se ha liquidado, la partida se aprueba o se rechaza; si ya se pagó,
   * la diferencia va en un ajuste (descuento o reintegro) que apunta a ella.
   */
  private async syncFixedItem(
    db: Db,
    item: FixedItem,
    wanted: boolean,
    reason: string,
    now: Date,
  ): Promise<void> {
    if (!item.settlementId) {
      const status = wanted ? 'approved' : 'rejected';
      if (item.status === status) return;
      const { count } = await db.salesCommissionItem.updateMany({
        where: { id: item.id, settlementId: null },
        data: {
          status,
          decidedById: null,
          decidedAt: now,
          decisionNote: wanted ? null : reason,
        },
      });
      // Si se acaba de liquidar, la diferencia va en un ajuste.
      if (count > 0) return;
    }
    const paid = await db.salesCommissionItem.aggregate({
      where: {
        status: 'approved',
        OR: [{ id: item.id }, { relatedItemId: item.id }],
      },
      _sum: { amount: true },
    });
    const target = wanted ? Number(item.amount) : 0;
    const delta = round2(target - Number(paid._sum.amount ?? 0));
    if (Math.abs(delta) < 0.01) return;
    await db.salesCommissionItem.create({
      data: {
        repId: item.repId,
        tenantId: item.tenantId,
        kind: 'adjustment',
        relatedItemId: item.id,
        description: `${delta < 0 ? 'Descuento' : 'Reintegro'}: ${item.description}`,
        month: salesMonth(now),
        amount: delta,
        status: 'approved',
        decidedById: null,
        decidedAt: now,
        decisionNote: delta < 0 ? reason : null,
      },
    });
  }

  // ------------------------------------------------------------------ cálculo

  /** Primer cobro (con importe) de cada tenant, aunque luego se devolviera. */
  async firstPaidByTenant(tenantIds: string[]): Promise<Map<string, Date>> {
    if (tenantIds.length === 0) return new Map();
    const rows = await this.admin.tenantSubscriptionPayment.groupBy({
      by: ['tenantId'],
      where: { tenantId: { in: tenantIds }, status: { in: PAID_STATUSES }, amount: { gt: 0 } },
      _min: { paidAt: true, createdAt: true },
    });
    return new Map(
      rows.map((r) => [r.tenantId, r._min.paidAt ?? r._min.createdAt ?? new Date()] as const),
    );
  }

  /** Recalcula las comisiones de todos los clientes que tienen o han tenido comercial. */
  async computeAll(now = new Date()): Promise<{ tenants: number; created: number }> {
    const rows = await this.admin.salesAssignment.findMany({
      where: { tenantId: { not: null } },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    let created = 0;
    for (const r of rows) {
      try {
        created += await this.computeTenant(r.tenantId!, now);
      } catch (err) {
        this.logger.warn(`[sales] comisiones del tenant ${r.tenantId}: ${String(err)}`);
      }
    }
    return { tenants: rows.length, created };
  }

  /**
   * Comisiones de un cliente: el % de cada cobro (y sus ajustes si se devuelve o
   * cambia lo que cuenta) y el fijo por la venta. Idempotente.
   *
   * - Un cobro devuelto (total o en parte) sigue contando con lo que queda, y
   *   uno anulado (o que ha dejado de estar cobrado) no cuenta: se descuenta
   *   entero, también del fijo, los objetivos y la recuperación.
   * - Los fijos (venta, extra y recuperación) se mantienen mientras quede algo
   *   cobrado: una devolución parcial no los toca, una entera los retira.
   * - El reparto entre plan y extras se guarda al cobrarse: contratar o quitar
   *   un extra después no cambia la comisión de cobros anteriores.
   * - Un comercial desactivado no genera comisiones nuevas; las devoluciones de
   *   lo que ya cobró se le siguen descontando.
   */
  async computeTenant(tenantId: string, now = new Date()): Promise<number> {
    // Los avisos salen después de confirmar los cambios.
    const notices: (() => Promise<unknown>)[] = [];
    const created = await this.withTenantLock(tenantId, (tx) =>
      this.computeInTx(tx, tenantId, now, notices),
    );
    for (const send of notices) await send();
    return created;
  }

  private async computeInTx(
    db: Db,
    tenantId: string,
    now: Date,
    notices: (() => Promise<unknown>)[],
  ): Promise<number> {
    const assignments: AssignmentWindow[] = (
      await db.salesAssignment.findMany({
        where: { tenantId },
        orderBy: { startedAt: 'asc' },
        select: { repId: true, startedAt: true, endedAt: true },
      })
    ).map((a) => ({ repId: a.repId, startedAt: a.startedAt, endedAt: a.endedAt }));
    if (assignments.length === 0) return 0;

    const assignedRepIds = assignments.map((a) => a.repId);
    const since = new Date(now.getTime() - RECHECK_DAYS * DAY);
    // Vuelve a pagar tras darse de baja: desde ese cobro, la mitad (decisión de la dirección).
    const recoveries = await db.salesRecovery.findMany({
      where: { tenantId, kind: 'client', wonAt: { not: null } },
      orderBy: { wonAt: 'asc' },
      select: { id: true, repId: true, wonAt: true, archivedAt: true },
    });
    const repIds = [...new Set([...assignedRepIds, ...recoveries.map((r) => r.repId)])];
    const [tenant, payments, allPaid, voided, items, claims, plans, reps, settings] =
      await Promise.all([
        db.tenant.findUnique({
          where: { id: tenantId },
          select: {
            name: true,
            status: true,
            canceledAt: true,
            updatedAt: true,
            deletedAt: true,
            subscription: { select: { plan: { select: { priceMonthly: true } } } },
            subscriptionAddons: {
              select: {
                addonId: true,
                priceMonthly: true,
                quantity: true,
                billingMode: true,
                createdAt: true,
                addon: { select: { name: true, isSystem: true } },
              },
            },
          },
        }),
        db.tenantSubscriptionPayment.findMany({
          where: {
            tenantId,
            amount: { gt: 0 },
            OR: [
              { status: { in: PAID_STATUSES }, paidAt: { gte: since } },
              // Los que ya comisionaron y se han devuelto hace poco o han dejado
              // de estar cobrados, por antiguos que sean.
              {
                salesCommissionItems: { some: { kind: 'revenue' } },
                OR: [{ status: { notIn: PAID_STATUSES } }, { refundedAt: { gte: since } }],
              },
            ],
          },
          orderBy: { paidAt: 'asc' },
          include: { invoice: { select: { taxRate: true, lines: true } } },
        }),
        db.tenantSubscriptionPayment.findMany({
          where: { tenantId, status: { in: PAID_STATUSES }, amount: { gt: 0 } },
          orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
          select: { paidAt: true, createdAt: true, amount: true, refundedAmount: true },
        }),
        db.tenantSubscriptionPayment.findMany({
          where: { tenantId, status: 'voided', amount: { gt: 0 } },
          select: { paidAt: true, createdAt: true },
        }),
        db.salesCommissionItem.findMany({ where: { tenantId } }),
        db.salesAddonClaim.findMany({
          where: { tenantId, status: 'approved' },
          select: {
            id: true,
            repId: true,
            tenantId: true,
            addonId: true,
            partOfSale: true,
            items: {
              where: { kind: 'addon_sale' },
              select: { status: true, settlementId: true },
            },
          },
        }),
        db.salesCommissionPlan.findMany({ where: { repId: { in: repIds } } }),
        db.superAdmin.findMany({
          where: { id: { in: repIds } },
          select: { id: true, isActive: true, role: true },
        }),
        db.platformBillingSettings.findFirst({ select: { taxRate: true } }),
      ]);
    if (!tenant) return 0;
    const planOf = new Map(plans.map((p) => [p.repId, p]));
    const activeRep = new Set(
      reps.filter((r) => r.isActive && r.role === 'sales').map((r) => r.id),
    );
    // Lo aprobado y los de la plataforma (trasteros de más), que son cuota del plan.
    const approved = new Set([
      ...claims.map((c) => c.addonId),
      ...tenant.subscriptionAddons.filter((a) => a.addon.isSystem).map((a) => a.addonId),
    ]);
    const planMonthly = Number(tenant.subscription?.plan.priceMonthly ?? 0);
    const defaultTax = Number(settings?.taxRate ?? 21);
    const first = allPaid[0];
    const firstPaidAt = first ? (first.paidAt ?? first.createdAt) : null;
    let created = 0;

    // Con pagos anulados después de volver, la vuelta es la del primer cobro que
    // sigue contando. Si todo lo cobrado desde entonces se ha devuelto, no vale.
    const at = (x: { paidAt: Date | null; createdAt: Date }) => x.paidAt ?? x.createdAt;
    const wonRecoveries = recoveries.map((r) => {
      const after = (x: { paidAt: Date | null; createdAt: Date }) =>
        at(x).getTime() > r.archivedAt.getTime();
      const back = allPaid.filter(after);
      const wonAt = voided.some(after) && back[0] ? at(back[0]) : r.wonAt!;
      const lost = voided.some(after) || back.length > 0;
      const valid = !lost || back.some((x) => netOf(x) > 0.005);
      const reason = back.length > 0 ? 'Se han devuelto' : 'Se han anulado';
      return { ...r, wonAt, valid, lostReason: `${reason} los pagos de su vuelta` };
    });
    const recoveryAt = (when: Date) =>
      [...wonRecoveries].reverse().find((r) => r.wonAt.getTime() <= when.getTime()) ?? null;

    for (const p of payments) {
      const counts = PAID_STATUSES.includes(p.status);
      const paidAt = p.paidAt ?? p.createdAt;
      const existing = items.filter(
        (i) => i.paymentId === p.id && i.kind === 'revenue' && i.status !== 'rejected',
      );
      const recovery = recoveryAt(paidAt);
      const repId = existing[0]?.repId ?? recovery?.repId ?? repAt(assignments, paidAt);
      if (!repId) continue;
      const plan = planOf.get(repId);
      // Cliente recuperado: la mitad de su %, y sus meses cuentan desde que volvió.
      const rate =
        existing[0]?.rate != null
          ? Number(existing[0].rate)
          : round2(
              Number(plan?.revenuePct ?? 0) * (recovery ? SALES_RECOVERY_COMMISSION_FACTOR : 1),
            );
      const windowStart = recovery ? recovery.wonAt : firstPaidAt;
      const isNew = existing.length === 0;
      if (isNew) {
        if (!counts) continue;
        if (!(rate > 0) || !activeRep.has(repId)) continue;
        if (paidAt.getTime() < now.getTime() - NEW_ITEM_WINDOW_DAYS * DAY) continue;
        if (
          plan?.revenueMonths &&
          windowStart &&
          paidAt.getTime() > addMonths(windowStart, plan.revenueMonths).getTime()
        ) {
          continue;
        }
      }
      const recoveryId = existing[0]?.recoveryId ?? recovery?.id ?? null;
      const gross = Number(p.amount);
      const kept = counts ? Math.max(0, gross - Number(p.refundedAmount ?? 0)) / gross : 0;
      const stored = existing.map((i) => parseSplit(i.split)).find((x) => x !== null) ?? null;
      // Reparto del cobro con los extras que tenía el cliente al pagar.
      const snapshot =
        stored ??
        splitPaymentForCommission({
          gross,
          refunded: 0,
          taxRate: p.invoice ? Number(p.invoice.taxRate) : defaultTax,
          provider: p.provider,
          description: p.description,
          lines: (p.invoice?.lines ?? []).map((l) => ({
            kind: l.kind,
            description: l.description,
            total: Number(l.total),
          })),
          planMonthly,
          addons: tenant.subscriptionAddons
            // Los trasteros de más pueden crearse justo después del primer pago
            // (al enlazar el Checkout): cuentan como cuota igualmente.
            .filter((a) => a.addon.isSystem || a.createdAt.getTime() <= paidAt.getTime())
            .map(
              (a): SplitAddon => ({
                addonId: a.addonId,
                name: a.addon.name,
                monthly: Number(a.priceMonthly) * a.quantity,
                billingMode: a.billingMode,
              }),
            ),
        });
      const base = commissionBase(scaleSplit(snapshot, kept), approved);
      const target = revenueCommission(base, rate);
      const current = round2(existing.reduce((s, i) => s + Number(i.amount), 0));
      const delta = round2(target - current);
      if (Math.abs(delta) < 0.01) continue;
      // Un pago que no existió se compensa en su mismo mes si aún no se había
      // liquidado: así no se paga ahora para descontarlo después.
      const sameMonth = !counts && existing.every((i) => !i.settlementId);
      await db.salesCommissionItem.create({
        data: {
          repId,
          tenantId,
          kind: 'revenue',
          paymentId: p.id,
          description: isNew
            ? `${recoveryId ? 'Recuperación: ' : ''}${rate} % de ${money(base)} cobrados a ${tenant.name}`
            : `Ajuste del cobro de ${tenant.name} (${
                !counts
                  ? 'pago anulado'
                  : delta < 0
                    ? 'devolución o extra no aprobado'
                    : 'extra aprobado o pago recuperado'
              })`,
          recoveryId,
          month: isNew ? monthOf(paidAt) : sameMonth ? existing[0]!.month : salesMonth(now),
          baseAmount: base,
          rate,
          amount: delta,
          status: 'approved',
          ...(stored ? {} : { split: snapshot as unknown as Prisma.InputJsonValue }),
        },
      });
      created += 1;
    }

    // Decisión 18: el fijo de los extras aprobados se crea con su primer cobro.
    const pendingFixed = await db.salesAddonClaim.findMany({
      where: {
        tenantId,
        status: 'approved',
        partOfSale: false,
        repId: { in: [...activeRep] },
        items: { none: { kind: 'addon_sale' } },
      },
      select: {
        id: true,
        repId: true,
        tenantId: true,
        addonId: true,
        addon: { select: { name: true } },
      },
    });
    for (const claim of pendingFixed) {
      if (!(await this.addonFirstChargedAt(db, tenantId, claim.addonId))) continue;
      if (await this.createAddonFixed(db, claim, claim.addon.name, null, now)) created += 1;
    }

    // Y se retira si el pago con el que se ganó se ha anulado o devuelto entero
    // (vuelve al cobrarlo, o si la devolución se deshace).
    const lostPayments = voided.length > 0 || allPaid.some((p) => netOf(p) <= 0.005);
    for (const claim of claims) {
      const fixed = claim.items[0];
      if (claim.partOfSale || !fixed) continue;
      const withdrawn =
        fixed.status !== 'approved' ||
        items.some((i) => i.claimId === claim.id && i.kind === 'adjustment');
      if (!lostPayments && !withdrawn) continue;
      const charged = await this.addonFirstChargedAt(db, tenantId, claim.addonId);
      let reason = 'Se ha devuelto su cobro';
      if (!charged && !(await this.addonFirstChargedAt(db, tenantId, claim.addonId, 'refunded'))) {
        if (!(await this.addonFirstChargedAt(db, tenantId, claim.addonId, 'voided'))) continue;
        reason = 'Se ha anulado su cobro';
      }
      if (!fixed.settlementId && (fixed.status === 'approved') === !!charged) continue;
      await this.syncClaimFixed(db, claim, !!charged, null, now, reason);
    }

    // Fijo por la venta: el primer cobro del cliente con el comercial.
    if (!firstPaidAt) {
      // Ya no queda ningún cobro: ni venta, ni fijo.
      await db.salesWin.deleteMany({ where: { tenantId } });
      const sale = items.find((i) => i.kind === 'sale');
      if (sale) {
        await this.syncFixedItem(db, sale, false, 'Se han anulado sus pagos', now);
      }
    }
    if (firstPaidAt) {
      const saleRep = repAt(assignments, firstPaidAt);
      const sale = items.find((i) => i.kind === 'sale');
      const netPaid = allPaid.reduce((s, x) => s + netOf(x), 0);
      if (saleRep && netPaid > 0.005) await this.ensureWin(db, tenantId, saleRep, firstPaidAt);
      if (saleRep && !sale && netPaid > 0.005 && activeRep.has(saleRep)) {
        const fixed = Number(planOf.get(saleRep)?.perSaleAmount ?? 0);
        const recent = firstPaidAt.getTime() >= now.getTime() - NEW_ITEM_WINDOW_DAYS * DAY;
        if (fixed > 0 && recent) {
          const { count } = await db.salesCommissionItem.createMany({
            data: {
              repId: saleRep,
              tenantId,
              kind: 'sale',
              description: `Venta: ${tenant.name}`,
              month: monthOf(firstPaidAt),
              amount: fixed,
              status: 'approved',
            },
            skipDuplicates: true,
          });
          created += count;
        }
        if (recent) {
          notices.push(() =>
            this.notify.repOnce(saleRep, `sale:${tenantId}`, 60 * 24 * 365 * 5, {
              type: 'sales.sale',
              title: `¡Venta! ${tenant.name} ha hecho su primer pago`,
              body: 'Ya es cliente de pago.',
              link: '/admin/sales/clients',
            }),
          );
        }
      }
      if (netPaid <= 0.005) {
        // Todo devuelto: la venta no cuenta.
        await db.salesWin.deleteMany({ where: { tenantId } });
      }
      if (sale) {
        // Garantía: si se da de baja antes de los meses del plan, el fijo no
        // cuenta (y vuelve si se reactiva).
        const guarantee = planOf.get(sale.repId)?.guaranteeMonths ?? null;
        const gone =
          !!tenant.deletedAt || tenant.status === 'cancelled' || tenant.status === 'suspended';
        const goneAt = tenant.canceledAt ?? tenant.deletedAt ?? tenant.updatedAt;
        const earlyChurn =
          guarantee != null &&
          gone &&
          goneAt.getTime() < addMonths(firstPaidAt, guarantee).getTime();
        await this.syncFixedItem(
          db,
          sale,
          netPaid > 0.005 && !earlyChurn,
          netPaid <= 0.005 ? 'Se ha devuelto todo lo cobrado' : `Baja antes de ${guarantee} meses`,
          now,
        );
      }
    }
    created += await this.syncRecoveryFixed(
      db,
      tenantId,
      tenant.name,
      wonRecoveries,
      planOf,
      activeRep,
      now,
      notices,
    );
    return created;
  }

  /**
   * Fijo por recuperar un cliente que se dio de baja: la mitad del fijo por
   * venta de su plan, una vez por recuperación, con su aviso. Si los pagos con
   * los que volvió se han anulado o devuelto enteros, se retira (y vuelve si
   * paga de verdad).
   */
  private async syncRecoveryFixed(
    db: Db,
    tenantId: string,
    tenantName: string,
    recoveries: { id: string; repId: string; wonAt: Date; valid: boolean; lostReason: string }[],
    planOf: Map<string, { perSaleAmount: Prisma.Decimal }>,
    activeRep: Set<string>,
    now: Date,
    notices: (() => Promise<unknown>)[],
  ): Promise<number> {
    let created = 0;
    for (const r of recoveries) {
      const item = await db.salesCommissionItem.findFirst({
        where: { recoveryId: r.id, kind: 'recovery' },
      });
      if (item) await this.syncFixedItem(db, item, r.valid, r.lostReason, now);
      if (item || !r.valid) continue;
      if (r.wonAt.getTime() < now.getTime() - NEW_ITEM_WINDOW_DAYS * DAY) continue;
      if (!activeRep.has(r.repId)) continue;
      const fixed = round2(
        Number(planOf.get(r.repId)?.perSaleAmount ?? 0) * SALES_RECOVERY_COMMISSION_FACTOR,
      );
      if (fixed > 0) {
        const { count } = await db.salesCommissionItem.createMany({
          data: {
            repId: r.repId,
            tenantId,
            kind: 'recovery',
            recoveryId: r.id,
            description: `Recuperación: ${tenantName} vuelve a contratar (la mitad de la venta)`,
            month: monthOf(r.wonAt),
            amount: fixed,
            status: 'approved',
          },
          skipDuplicates: true,
        });
        created += count;
      }
      notices.push(() =>
        this.notify.repOnce(r.repId, `recovery:${r.id}`, 60 * 24 * 365 * 5, {
          type: 'sales.recovered',
          title: `¡Recuperado! ${tenantName} vuelve a contratar`,
          body: 'Por esta recuperación cobras la mitad de la comisión de venta y de cuota.',
          link: '/admin/sales/results',
        }),
      );
    }
    return created;
  }

  /**
   * La venta de un cliente (su primer pago) queda anotada con lo que aportaba
   * al mes entonces: los objetivos no cambian si después sube o baja de plan.
   */
  private async ensureWin(db: Db, tenantId: string, repId: string, paidAt: Date): Promise<void> {
    const exists = await db.salesWin.findUnique({
      where: { tenantId },
      select: { tenantId: true },
    });
    if (exists) return;
    const monthly = (await this.monthlyByTenant([tenantId], db)).get(tenantId) ?? 0;
    await db.salesWin.createMany({
      data: { tenantId, repId, month: monthOf(paidAt), paidAt, monthly },
      skipDuplicates: true,
    });
  }

  // ------------------------------------------------------------------ partidas

  private async itemDtos(
    rows: Prisma.SalesCommissionItemGetPayload<{
      include: { rep: { select: { fullName: true } }; tenant: { select: { name: true } } };
    }>[],
  ): Promise<SalesCommissionItemDto[]> {
    const requesterIds = [
      ...new Set(rows.map((r) => r.requestedById).filter((x): x is string => !!x)),
    ];
    const requesters = requesterIds.length
      ? await this.admin.superAdmin.findMany({
          where: { id: { in: requesterIds } },
          select: { id: true, fullName: true },
        })
      : [];
    const names = new Map(requesters.map((r) => [r.id, r.fullName]));
    return rows.map((r) => ({
      id: r.id,
      repId: r.repId,
      repName: r.rep.fullName,
      tenantId: r.tenantId,
      tenantName: r.tenant?.name ?? null,
      kind: r.kind as SalesCommissionKind,
      description: r.description,
      month: r.month,
      baseAmount: r.baseAmount != null ? Number(r.baseAmount) : null,
      rate: r.rate != null ? Number(r.rate) : null,
      amount: Number(r.amount),
      status: r.status as SalesCommissionStatus,
      settlementId: r.settlementId,
      requestedByName: r.requestedById ? (names.get(r.requestedById) ?? null) : null,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      decisionNote: r.decisionNote,
      recovery: !!r.recoveryId,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async items(filter: {
    repId?: string;
    month?: string;
    status?: string;
    tenantId?: string;
    take?: number;
  }): Promise<SalesCommissionItemDto[]> {
    const rows = await this.admin.salesCommissionItem.findMany({
      where: {
        ...(filter.repId ? { repId: filter.repId } : {}),
        ...(filter.month ? { month: filter.month } : {}),
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.tenantId ? { tenantId: filter.tenantId } : {}),
      },
      orderBy: [{ month: 'desc' }, { createdAt: 'desc' }],
      take: filter.take ?? 500,
      include: { rep: { select: { fullName: true } }, tenant: { select: { name: true } } },
    });
    return this.itemDtos(rows);
  }

  /** Lo que ve el comercial: su plan, sus partidas y los totales. */
  async view(repId: string, now = new Date()): Promise<SalesCommissionsDto> {
    const month = salesMonth(now);
    const [plan, items, sums] = await Promise.all([
      this.getPlan(repId),
      this.items({ repId, take: 400 }),
      this.admin.salesCommissionItem.groupBy({
        by: ['status'],
        where: { repId },
        _sum: { amount: true },
      }),
    ]);
    const [unsettled, settled, monthSum] = await Promise.all([
      this.admin.salesCommissionItem.aggregate({
        where: { repId, status: 'approved', settlementId: null },
        _sum: { amount: true },
      }),
      this.admin.salesCommissionItem.aggregate({
        where: { repId, status: 'approved', settlementId: { not: null } },
        _sum: { amount: true },
      }),
      this.admin.salesCommissionItem.aggregate({
        where: { repId, status: 'approved', month },
        _sum: { amount: true },
      }),
    ]);
    const pending = Number(sums.find((s) => s.status === 'pending')?._sum.amount ?? 0);
    return {
      plan,
      items,
      totals: {
        approvedUnsettled: round2(Number(unsettled._sum.amount ?? 0)),
        pending: round2(pending),
        month: round2(Number(monthSum._sum.amount ?? 0)),
        settled: round2(Number(settled._sum.amount ?? 0)),
      },
      recovery: await this.recoveryStats(repId, now),
    };
  }

  // ------------------------------------------------------------ recuperados

  /**
   * Recuperados de un comercial: archivados que volvió a trabajar (o clientes
   * que volvieron a pagar) y los que acabaron pagando, del mes y de 12 meses.
   */
  async recoveryStats(repId: string, now = new Date()): Promise<SalesRecoveryStatsDto> {
    const month = monthRange(salesMonth(now)).from;
    const year = new Date(now.getTime() - 365 * DAY);
    const today = new Date(`${madridToday(now)}T00:00:00Z`);
    const [recoveredMonth, wonMonth, recovered12m, won12m, due] = await Promise.all([
      this.admin.salesRecovery.count({ where: { repId, recoveredAt: { gte: month } } }),
      this.admin.salesRecovery.count({ where: { repId, wonAt: { gte: month } } }),
      this.admin.salesRecovery.count({ where: { repId, recoveredAt: { gte: year } } }),
      this.admin.salesRecovery.count({ where: { repId, wonAt: { gte: year } } }),
      this.admin.platformLead.count({
        where: {
          salesRepId: repId,
          discardedAt: null,
          status: 'lost',
          salesArchivedAt: { not: null },
          salesRecoverOn: { lte: today },
        },
      }),
    ]);
    return { recoveredMonth, wonMonth, recovered12m, won12m, due };
  }

  /** Recuperados y ganados por comercial desde `from` (comparativa del equipo). */
  async recoveriesByRep(
    repIds: string[],
    from: Date,
  ): Promise<Map<string, { recovered: number; won: number }>> {
    const [recovered, won] = await Promise.all([
      this.admin.salesRecovery.groupBy({
        by: ['repId'],
        where: { repId: { in: repIds }, recoveredAt: { gte: from } },
        _count: { _all: true },
      }),
      this.admin.salesRecovery.groupBy({
        by: ['repId'],
        where: { repId: { in: repIds }, wonAt: { gte: from } },
        _count: { _all: true },
      }),
    ]);
    const out = new Map<string, { recovered: number; won: number }>();
    for (const id of repIds) {
      out.set(id, {
        recovered: recovered.find((r) => r.repId === id)?._count._all ?? 0,
        won: won.find((r) => r.repId === id)?._count._all ?? 0,
      });
    }
    return out;
  }

  /** El comercial pide cobrar un concepto (p. ej. una migración) por un cliente suyo. */
  async requestConcept(
    repId: string,
    input: RequestSalesConceptInput,
  ): Promise<SalesCommissionsDto> {
    const [tenant, concept] = await Promise.all([
      this.admin.tenant.findFirst({
        where: { id: input.tenantId, salesRepId: repId, deletedAt: null },
        select: { name: true },
      }),
      this.admin.salesCommissionConcept.findFirst({
        where: { id: input.conceptId, repId, isActive: true },
      }),
    ]);
    if (!tenant)
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Cliente no encontrado' });
    if (!concept)
      throw new NotFoundException({ code: 'concept_not_found', message: 'Concepto no encontrado' });
    await this.admin.salesCommissionItem.create({
      data: {
        repId,
        tenantId: input.tenantId,
        kind: 'concept',
        conceptId: concept.id,
        description: `${concept.name}: ${tenant.name}${input.note ? ` — ${input.note}` : ''}`,
        month: salesMonth(),
        amount: concept.amount,
        status: 'pending',
        requestedById: repId,
      },
    });
    await this.notify.team({
      type: 'sales.concept_request',
      title: `Comisión por «${concept.name}» para aprobar`,
      body: `${tenant.name} · ${money(Number(concept.amount))}`,
      link: '/admin/sales-team/pending',
    });
    return this.view(repId);
  }

  /** La dirección añade un concepto o un ajuste (aprobado). */
  async createItem(
    input: CreateSalesCommissionItemInput,
    byId: string,
  ): Promise<SalesCommissionItemDto> {
    await this.assertRep(input.repId);
    const tenant = await this.admin.tenant.findUnique({
      where: { id: input.tenantId },
      select: { name: true },
    });
    if (!tenant)
      throw new NotFoundException({ code: 'tenant_not_found', message: 'Tenant no encontrado' });
    let amount = input.amount ?? 0;
    let description = input.description ?? '';
    if (input.kind === 'concept') {
      const concept = await this.admin.salesCommissionConcept.findFirst({
        where: { id: input.conceptId!, repId: input.repId },
      });
      if (!concept) {
        throw new NotFoundException({
          code: 'concept_not_found',
          message: 'Concepto no encontrado',
        });
      }
      amount = input.amount ?? Number(concept.amount);
      description = `${concept.name}: ${tenant.name}${input.description ? ` — ${input.description}` : ''}`;
    }
    const now = new Date();
    const row = await this.admin.salesCommissionItem.create({
      data: {
        repId: input.repId,
        tenantId: input.tenantId,
        kind: input.kind,
        conceptId: input.kind === 'concept' ? input.conceptId! : null,
        description,
        month: salesMonth(now),
        amount,
        status: 'approved',
        requestedById: byId,
        decidedById: byId,
        decidedAt: now,
      },
      include: { rep: { select: { fullName: true } }, tenant: { select: { name: true } } },
    });
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.commission_item_created',
      targetType: 'tenant',
      targetId: input.tenantId,
      targetTenantId: input.tenantId,
      changes: { repId: input.repId, kind: input.kind, amount },
    });
    const [dto] = await this.itemDtos([row]);
    return dto!;
  }

  async decideItem(
    itemId: string,
    approve: boolean,
    note: string | undefined,
    byId: string,
  ): Promise<SalesCommissionItemDto> {
    const item = await this.admin.salesCommissionItem.findUnique({ where: { id: itemId } });
    if (!item)
      throw new NotFoundException({ code: 'item_not_found', message: 'Comisión no encontrada' });
    if (item.settlementId) {
      throw new ConflictException({
        code: 'item_settled',
        message: 'Ya está en una liquidación: para corregirla, añade un ajuste',
      });
    }
    if (item.status !== 'pending') {
      // Las calculadas solas (cobros, ventas, extras) se recalculan: rechazarlas
      // a mano haría que volvieran a salir. Para corregirlas, un ajuste.
      throw new ConflictException({
        code: 'item_not_pending',
        message: 'Ya está decidida: para corregirla, añade un ajuste',
      });
    }
    const row = await this.admin.salesCommissionItem.update({
      where: { id: itemId },
      data: {
        status: approve ? 'approved' : 'rejected',
        decidedById: byId,
        decidedAt: new Date(),
        decisionNote: note?.trim() || null,
      },
      include: { rep: { select: { fullName: true } }, tenant: { select: { name: true } } },
    });
    await this.audit.record({
      superAdminId: byId,
      action: approve
        ? 'admin.sales.commission_item_approved'
        : 'admin.sales.commission_item_rejected',
      targetType: 'tenant',
      targetId: item.tenantId,
      targetTenantId: item.tenantId,
      changes: { itemId, amount: Number(item.amount) },
    });
    {
      await this.notify.rep(item.repId, {
        type: 'sales.claim_decided',
        title: approve ? `Aprobada: ${item.description}` : `Rechazada: ${item.description}`,
        body: note?.trim() || null,
        link: '/admin/sales/results',
      });
    }
    const [dto] = await this.itemDtos([row]);
    return dto!;
  }

  // ---------------------------------------------------------- liquidaciones

  async settlements(repId?: string): Promise<SalesSettlementDto[]> {
    const rows = await this.admin.salesSettlement.findMany({
      where: repId ? { repId } : {},
      orderBy: [{ month: 'desc' }, { createdAt: 'desc' }],
      take: 200,
      include: { rep: { select: { fullName: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      repId: r.repId,
      repName: r.rep.fullName,
      month: r.month,
      total: Number(r.total),
      itemsCount: r.itemsCount,
      status: r.status === 'paid' ? 'paid' : 'pending_payment',
      paidAt: r.paidAt?.toISOString() ?? null,
      note: r.note,
      receivedAt: r.receivedAt?.toISOString() ?? null,
      receivedNote: r.receivedNote,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * Cierra el mes: todo lo aprobado sin liquidar hasta ese mes, ya pagado (se
   * paga en efectivo). No se avisa al comercial: lo ve en «Mis comisiones». Con
   * saldo negativo o a cero no hay liquidación: se arrastra a la siguiente.
   */
  async createSettlement(
    input: CreateSalesSettlementInput,
    byId: string,
  ): Promise<SalesSettlementDto> {
    await this.assertRep(input.repId);
    const toSettle = {
      repId: input.repId,
      status: 'approved',
      settlementId: null,
      month: { lte: input.month },
    };
    // Al día antes de pagar: una anulación o devolución de la última hora cuenta.
    const clients = await this.admin.salesCommissionItem.findMany({
      where: { ...toSettle, tenantId: { not: null } },
      distinct: ['tenantId'],
      select: { tenantId: true },
    });
    for (const c of clients) await this.computeTenant(c.tenantId!);
    const items = await this.admin.salesCommissionItem.findMany({
      where: toSettle,
      select: { id: true, amount: true },
    });
    if (items.length === 0) {
      throw new BadRequestException({
        code: 'nothing_to_settle',
        message: 'No hay comisiones aprobadas sin liquidar hasta ese mes',
      });
    }
    const total = round2(items.reduce((s, i) => s + Number(i.amount), 0));
    if (!(total > 0)) {
      // Los descuentos superan a lo ganado: queda pendiente y se resta de la siguiente.
      throw new BadRequestException({
        code: 'settlement_not_positive',
        message: `No hay nada que pagar: lo pendiente hasta ese mes suma ${money(total)}. Se tendrá en cuenta en la próxima liquidación.`,
      });
    }
    let settlementId: string;
    try {
      settlementId = await this.admin.$transaction(async (tx) => {
        const settlement = await tx.salesSettlement.create({
          data: {
            repId: input.repId,
            month: input.month,
            total,
            itemsCount: items.length,
            note: input.note?.trim() || null,
            createdById: byId,
            status: 'paid',
            paidAt: new Date(),
            paidById: byId,
          },
        });
        const { count } = await tx.salesCommissionItem.updateMany({
          where: { id: { in: items.map((i) => i.id) }, settlementId: null, status: 'approved' },
          data: { settlementId: settlement.id },
        });
        if (count !== items.length) {
          throw new ConflictException({
            code: 'settlement_changed',
            message: 'Las comisiones han cambiado mientras se liquidaban: vuelve a intentarlo',
          });
        }
        return settlement.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException({
          code: 'settlement_exists',
          message: 'Ya hay una liquidación de ese mes para este comercial',
        });
      }
      throw err;
    }
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.settlement_created',
      targetType: 'super_admin',
      targetId: input.repId,
      changes: { month: input.month, total, items: items.length, paidInCash: true },
    });
    const [dto] = (await this.settlements(input.repId)).filter((s) => s.id === settlementId);
    return dto!;
  }

  async markSettlementPaid(id: string, byId: string): Promise<SalesSettlementDto> {
    const row = await this.admin.salesSettlement.findUnique({ where: { id } });
    if (!row)
      throw new NotFoundException({
        code: 'settlement_not_found',
        message: 'Liquidación no encontrada',
      });
    await this.admin.salesSettlement.update({
      where: { id },
      data: { status: 'paid', paidAt: new Date(), paidById: byId },
    });
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.settlement_paid',
      targetType: 'super_admin',
      targetId: row.repId,
      changes: { settlementId: id, total: Number(row.total) },
    });
    const [dto] = (await this.settlements(row.repId)).filter((s) => s.id === id);
    return dto!;
  }

  /** El comercial confirma que ha recibido la liquidación (en efectivo). */
  async acknowledgeSettlement(
    repId: string,
    id: string,
    note: string | undefined,
  ): Promise<SalesSettlementDto> {
    const { count } = await this.admin.salesSettlement.updateMany({
      where: { id, repId, status: 'paid', receivedAt: null },
      data: { receivedAt: new Date(), receivedNote: note?.trim() || null },
    });
    if (count === 0) {
      const exists = await this.admin.salesSettlement.findFirst({
        where: { id, repId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException({
          code: 'settlement_not_found',
          message: 'Liquidación no encontrada',
        });
      }
      throw new ConflictException({
        code: 'settlement_already_received',
        message: 'Ya la habías marcado como recibida',
      });
    }
    const [dto] = (await this.settlements(repId)).filter((s) => s.id === id);
    return dto!;
  }

  /** Justificante de una liquidación (HTML para el PDF). `repId` = solo si es suya. */
  async settlementReceiptHtml(id: string, repId?: string): Promise<string> {
    const row = await this.admin.salesSettlement.findFirst({
      where: { id, ...(repId ? { repId } : {}) },
      include: {
        rep: { select: { fullName: true, email: true } },
        items: {
          orderBy: [{ month: 'asc' }, { createdAt: 'asc' }],
          include: { tenant: { select: { name: true } } },
        },
      },
    });
    if (!row) {
      throw new NotFoundException({
        code: 'settlement_not_found',
        message: 'Liquidación no encontrada',
      });
    }
    const paidBy = row.paidById
      ? await this.admin.superAdmin.findUnique({
          where: { id: row.paidById },
          select: { fullName: true },
        })
      : null;
    return renderSettlementReceipt({
      repName: row.rep.fullName,
      repEmail: row.rep.email,
      month: row.month,
      total: Number(row.total),
      paidAt: row.paidAt,
      paidByName: paidBy?.fullName ?? null,
      receivedAt: row.receivedAt,
      receivedNote: row.receivedNote,
      note: row.note,
      items: row.items.map((i) => ({
        month: i.month,
        tenantName: i.tenant?.name ?? null,
        kind: i.kind,
        description: i.description,
        amount: Number(i.amount),
      })),
    });
  }

  async settlementReceiptPdf(id: string, repId?: string): Promise<Buffer> {
    const html = await this.settlementReceiptHtml(id, repId);
    const puppeteer = await loadPuppeteer();
    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({
        format: 'A4',
        margin: { top: '18mm', bottom: '18mm', left: '16mm', right: '16mm' },
      });
      return Buffer.from(pdf);
    } finally {
      await browser.close();
    }
  }

  // ---------------------------------------------------------- cierre de mes

  /**
   * Cierra un mes ya terminado: el tramo (si llegó a las ventas de un tramo,
   * cada venta del mes paga el fijo del tramo) y el bonus por cumplir el
   * objetivo. Cada uno sale una vez por comercial y mes.
   */
  async closeMonth(month: string, now = new Date()): Promise<{ tiers: number; bonuses: number }> {
    if (month >= salesMonth(now)) {
      throw new BadRequestException({
        code: 'month_not_closed',
        message: 'El mes aún no ha terminado',
      });
    }
    const plans = await this.admin.salesCommissionPlan.findMany({
      where: { rep: { role: 'sales' } },
    });
    const achieved = await this.monthAchievements(month);
    let tiers = 0;
    let bonuses = 0;
    for (const plan of plans) {
      const repId = plan.repId;
      const saleTiers = parseTiers(plan.saleTiers);
      if (saleTiers.length > 0) {
        // Una venta ya liquidada y después descontada entera no cuenta.
        const sold = await this.admin.salesCommissionItem.findMany({
          where: { repId, kind: 'sale', status: 'approved', month },
          select: {
            amount: true,
            corrections: { where: { status: 'approved' }, select: { amount: true } },
          },
        });
        const sales = sold.filter(
          (i) => i.corrections.reduce((sum, c) => sum + Number(c.amount), Number(i.amount)) > 0.005,
        ).length;
        const extra = saleTierExtra(saleTiers, Number(plan.perSaleAmount), sales);
        if (extra > 0) {
          const ok = await this.createMonthItem(repId, month, 'tier', extra, {
            description: `Tramo de ${monthNameEs(month)}: ${sales} ventas`,
          });
          if (ok) tiers += 1;
        }
      }
      const bonus = Number(plan.targetBonus);
      if (bonus > 0) {
        const target = await this.admin.salesTarget.findUnique({
          where: { repId_month: { repId, month } },
        });
        const got = achieved.get(repId) ?? { newClients: 0, newMrr: 0 };
        const hasTarget = !!target && (target.newClients > 0 || Number(target.newMrr) > 0);
        if (
          hasTarget &&
          got.newClients >= target.newClients &&
          got.newMrr >= Number(target.newMrr)
        ) {
          const ok = await this.createMonthItem(repId, month, 'bonus', bonus, {
            description: `Objetivo de ${monthNameEs(month)} cumplido`,
          });
          if (ok) bonuses += 1;
        }
      }
    }
    return { tiers, bonuses };
  }

  private async createMonthItem(
    repId: string,
    month: string,
    kind: 'tier' | 'bonus',
    amount: number,
    extra: { description: string },
  ): Promise<boolean> {
    try {
      await this.admin.salesCommissionItem.create({
        data: { repId, tenantId: null, kind, month, amount, status: 'approved', ...extra },
      });
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
    await this.notify.rep(repId, {
      type: 'sales.month_closed',
      title:
        kind === 'bonus'
          ? `¡Objetivo cumplido! Bonus de ${money(amount)}`
          : `Has llegado a un tramo: ${money(amount)} más`,
      body: extra.description,
      link: '/admin/sales/results',
    });
    return true;
  }

  // ------------------------------------------------------------- resultados

  /** Lo que aporta al mes cada tenant (plan + extras activos). */
  async monthlyByTenant(tenantIds: string[], db: Db = this.admin): Promise<Map<string, number>> {
    if (tenantIds.length === 0) return new Map();
    const [subs, addons] = await Promise.all([
      db.tenantSubscription.findMany({
        where: { tenantId: { in: tenantIds } },
        select: { tenantId: true, plan: { select: { priceMonthly: true } } },
      }),
      db.tenantSubscriptionAddon.findMany({
        where: { tenantId: { in: tenantIds }, suspendedAt: null },
        select: { tenantId: true, priceMonthly: true, quantity: true },
      }),
    ]);
    const out = new Map<string, number>();
    for (const s of subs) out.set(s.tenantId, Number(s.plan.priceMonthly));
    for (const a of addons) {
      out.set(a.tenantId, (out.get(a.tenantId) ?? 0) + Number(a.priceMonthly) * a.quantity);
    }
    for (const [k, v] of out) out.set(k, round2(v));
    return out;
  }

  /**
   * Clientes nuevos de cada comercial en el mes (su primer pago fue ese mes, en
   * hora de España, y con él) y lo que aportaban al mes al pagar.
   */
  async monthAchievements(
    month: string,
  ): Promise<Map<string, { newClients: number; newMrr: number }>> {
    await this.ensureWinsOf(month);
    const wins = await this.admin.salesWin.findMany({
      where: { month },
      select: { repId: true, monthly: true },
    });
    const out = new Map<string, { newClients: number; newMrr: number }>();
    for (const w of wins) {
      const cur = out.get(w.repId) ?? { newClients: 0, newMrr: 0 };
      cur.newClients += 1;
      cur.newMrr = round2(cur.newMrr + Number(w.monthly));
      out.set(w.repId, cur);
    }
    return out;
  }

  /** Anota las ventas del mes que aún no estén (el cálculo horario aún no ha pasado). */
  private async ensureWinsOf(month: string): Promise<void> {
    const { from, to } = monthRange(month);
    const rows = await this.admin.$queryRaw<{ tenant_id: string; first_paid: Date }[]>`
      SELECT p.tenant_id, MIN(COALESCE(p.paid_at, p.created_at)) AS first_paid
        FROM tenant_subscription_payments p
       WHERE p.status IN ('paid', 'partially_refunded', 'refunded') AND p.amount > 0
         AND NOT EXISTS (SELECT 1 FROM sales_wins w WHERE w.tenant_id = p.tenant_id)
         AND EXISTS (SELECT 1 FROM sales_assignments a WHERE a.tenant_id = p.tenant_id)
       GROUP BY p.tenant_id
      HAVING MIN(COALESCE(p.paid_at, p.created_at)) >= ${from}
         AND MIN(COALESCE(p.paid_at, p.created_at)) < ${to}
         AND SUM(p.amount - p.refunded_amount) > 0.005`;
    if (rows.length === 0) return;
    const assignments = await this.admin.salesAssignment.findMany({
      where: { tenantId: { in: rows.map((r) => r.tenant_id) } },
      select: { tenantId: true, repId: true, startedAt: true, endedAt: true },
    });
    for (const r of rows) {
      const own = assignments
        .filter((a) => a.tenantId === r.tenant_id)
        .map((a) => ({ repId: a.repId, startedAt: a.startedAt, endedAt: a.endedAt }));
      const repId = repAt(own, r.first_paid);
      if (repId) await this.ensureWin(this.admin, r.tenant_id, repId, r.first_paid);
    }
  }

  async commissionByRep(month: string): Promise<Map<string, number>> {
    const rows = await this.admin.salesCommissionItem.groupBy({
      by: ['repId'],
      where: { status: 'approved', month },
      _sum: { amount: true },
    });
    return new Map(rows.map((r) => [r.repId, round2(Number(r._sum.amount ?? 0))]));
  }

  // --------------------------------------------------------------- objetivos

  async targets(repId: string, months = 6, now = new Date()): Promise<SalesTargetDto[]> {
    const list: string[] = [];
    const d = new Date(now.getTime());
    for (let i = 0; i < months; i++) {
      list.push(salesMonth(addMonths(d, -i)));
    }
    const rows = await this.admin.salesTarget.findMany({
      where: { repId, month: { in: list } },
    });
    const byMonth = new Map(rows.map((r) => [r.month, r]));
    const out: SalesTargetDto[] = [];
    for (const m of list) {
      const t = byMonth.get(m);
      const achieved = (await this.monthAchievements(m)).get(repId) ?? { newClients: 0, newMrr: 0 };
      if (!t && achieved.newClients === 0) continue;
      out.push({
        month: m,
        newClients: t?.newClients ?? 0,
        newMrr: Number(t?.newMrr ?? 0),
        achieved,
      });
    }
    return out;
  }

  async targetFor(repId: string, month: string): Promise<SalesTargetDto | null> {
    const t = await this.admin.salesTarget.findUnique({
      where: { repId_month: { repId, month } },
    });
    if (!t) return null;
    const achieved = (await this.monthAchievements(month)).get(repId) ?? {
      newClients: 0,
      newMrr: 0,
    };
    return { month, newClients: t.newClients, newMrr: Number(t.newMrr), achieved };
  }

  async upsertTarget(
    repId: string,
    input: UpsertSalesTargetInput,
    byId: string,
  ): Promise<SalesTargetDto[]> {
    await this.assertRep(repId);
    const previous = await this.admin.salesTarget.findUnique({
      where: { repId_month: { repId, month: input.month } },
      select: { newClients: true, newMrr: true },
    });
    await this.admin.salesTarget.upsert({
      where: { repId_month: { repId, month: input.month } },
      create: { repId, month: input.month, newClients: input.newClients, newMrr: input.newMrr },
      update: { newClients: input.newClients, newMrr: input.newMrr },
    });
    await this.audit.record({
      superAdminId: byId,
      action: 'admin.sales.target_saved',
      targetType: 'super_admin',
      targetId: repId,
      changes: {
        ...input,
        ...(previous ? { previous: { ...previous, newMrr: Number(previous.newMrr) } } : {}),
      },
    });
    return this.targets(repId);
  }
}

/** Las condiciones de un comercial, para comparar antes y después en el registro. */
function planFields(plan: Record<string, unknown> | null): Record<string, unknown> {
  if (!plan) return {};
  const money = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    revenuePct: money(plan.revenuePct),
    revenueMonths: plan.revenueMonths,
    perSaleAmount: money(plan.perSaleAmount),
    perAddonAmount: money(plan.perAddonAmount),
    guaranteeMonths: plan.guaranteeMonths,
    saleTiers: plan.saleTiers,
    targetBonus: money(plan.targetBonus),
    notes: plan.notes,
  };
}
