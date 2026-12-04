import { Injectable } from '@nestjs/common';
import { effectiveFeaturesFromList, resolvePlanFeatures } from '@storageos/shared';

import { todayInTimezone, zonedDayStart, zonedNextDayStart } from '../../common/format';
import { RECEIVABLE_KIND } from '../../common/invoice-kinds';
import { liveOverrideWhere } from '../../common/tenant-features';
import { PrismaAdminService } from '../database/prisma-admin.service';
import { PrismaService } from '../database/prisma.service';

import {
  ALL_FACILITIES,
  contractLifecycle,
  contractWhere,
  invalidDate,
  invoiceWhere,
  leadWhere,
  LIFECYCLE_SELECT,
  LIVE_CONTRACT_WHERE,
  liveMrr,
  monthlyFee,
  MONTHLY_FEE_SELECT,
  SIGNED_CONTRACT_WHERE,
  unitWhere,
  type AnalyticsScope,
} from './analytics-scope';
import {
  CASH_METHOD_WHERE,
  collectedWhere,
  currentYearMonth,
  INVOICED_SELECT,
  invoicedAmount,
  invoicedWhere,
  newCustomers,
  receivables,
  tenantTimezone,
  unitCounts,
  zonedMonthKey,
  zonedMonthStart,
} from './business-metrics';

import type { Prisma } from '@storageos/database';
import type {
  AgingKpiDto,
  ChurnKpiDto,
  CustomerStatsKpiDto,
  LeadsFunnelKpiDto,
  LeadsUtmKpiDto,
  MonthlyRevenueKpiDto,
  OccupancyKpiDto,
  RevenueKpiDto,
  SeoChecklistDto,
  SeoChecklistItemDto,
  TenantFeature,
  WebPerformanceDto,
} from '@storageos/shared';

function toNumber(value: Prisma.Decimal | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  return Number(value);
}

function parseYearMonth(yearMonth: string, field = 'mes'): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(yearMonth);
  const year = match ? Number(match[1]) : NaN;
  const month = match ? Number(match[2]) : NaN;
  if (!match || month < 1 || month > 12 || year < 2000 || year > 2100) {
    throw invalidDate(field, yearMonth);
  }
  return { year, month };
}

function formatYearMonth(year: number, month: number): string {
  return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}`;
}

function monthStartUtc(year: number, month: number): Date {
  return new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
}

/** Parsea un "YYYY-MM" a índice absoluto de mes (year*12 + month-1). null si inválido. */
function parseYearMonthIdx(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return year * 12 + (month - 1);
}

const MONTH_RANGE_MAX = 36;

/**
 * Lista de meses (más antiguo → actual) a partir de un rango `from`/`to`
 * ("YYYY-MM") o, si no hay rango válido, los últimos `months` meses hasta hoy.
 * Acota a `MONTH_RANGE_MAX` meses por seguridad.
 */
function resolveMonthList(
  opts: { months?: number; from?: string; to?: string },
  curIdx: number,
): { year: number; month: number; key: string }[] {
  let startIdx: number;
  let endIdx: number;
  const fromIdx = parseYearMonthIdx(opts.from);
  const toIdx = parseYearMonthIdx(opts.to);
  if (fromIdx !== null && toIdx !== null) {
    startIdx = Math.min(fromIdx, toIdx);
    endIdx = Math.max(fromIdx, toIdx);
    // No proyectar al futuro: el tope es el mes actual.
    if (endIdx > curIdx) endIdx = curIdx;
    if (startIdx > endIdx) startIdx = endIdx;
    if (endIdx - startIdx + 1 > MONTH_RANGE_MAX) startIdx = endIdx - (MONTH_RANGE_MAX - 1);
  } else {
    const span = Math.min(MONTH_RANGE_MAX, Math.max(1, Math.trunc(opts.months ?? 12) || 12));
    endIdx = curIdx;
    startIdx = curIdx - (span - 1);
  }

  const list: { year: number; month: number; key: string }[] = [];
  for (let idx = startIdx; idx <= endIdx; idx++) {
    const year = Math.floor(idx / 12);
    const month = (idx % 12) + 1;
    list.push({ year, month, key: formatYearMonth(year, month) });
  }
  return list;
}

/** `YYYY-MM-DD` de un día guardado como medianoche UTC. */
function median(list: number[]): number | null {
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function nextMonthStartUtc(year: number, month: number): Date {
  return month === 12 ? monthStartUtc(year + 1, 1) : monthStartUtc(year, month + 1);
}

function parseDate(value: string, field = 'fecha'): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw invalidDate(field, value);
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(match[3])) {
    throw invalidDate(field, value);
  }
  return d;
}

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: PrismaAdminService,
  ) {}

  // ---------------------------------------------------------------------------
  // 1. Ocupacion
  // ---------------------------------------------------------------------------
  async getOccupancy(
    tenantId: string,
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<OccupancyKpiDto> {
    const units = unitWhere(scope);
    const facilityIdWhere = scope.ids ? { id: { in: scope.ids } } : {};

    return this.prisma.withTenant(async (tx) => {
      const [counts, potential, live, facilities] = await Promise.all([
        unitCounts(tx, scope),
        // Lo que se ingresaría con todo alquilado: el precio de cada trastero que
        // se puede alquilar (los que están en mantenimiento o bloqueados no).
        tx.unit.aggregate({
          where: { ...units, status: { in: ['available', 'reserved', 'occupied'] } },
          _sum: { basePriceMonthly: true },
        }),
        liveMrr(tx, scope),
        tx.facility.findMany({
          where: { deletedAt: null, ...facilityIdWhere },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
      ]);

      const totalUnits = counts.total;
      const occupiedUnits = counts.occupied;
      const reservedUnits = counts.reserved;
      const availableUnits = counts.available;
      const outOfServiceUnits = counts.outOfService;
      const physicalOccupancy = totalUnits === 0 ? 0 : occupiedUnits / totalUnits;
      const mrrActual = live.mrr;
      const mrrPotential = Math.round(toNumber(potential._sum.basePriceMonthly) * 100) / 100;
      const economicOccupancy = mrrPotential === 0 ? 0 : Math.min(1, mrrActual / mrrPotential);

      const perFacility = facilities.map((f) => {
        const row = counts.byFacility.get(f.id) ?? {};
        const total = Object.values(row).reduce((sum, n) => sum + n, 0);
        const occupied = row.occupied ?? 0;
        const reserved = row.reserved ?? 0;
        const available = row.available ?? 0;
        return {
          facilityId: f.id,
          facilityName: f.name,
          total,
          occupied,
          reserved,
          available,
          outOfService: total - occupied - reserved - available,
        };
      });

      return {
        totalUnits,
        occupiedUnits,
        reservedUnits,
        availableUnits,
        outOfServiceUnits,
        byStatus: counts.byStatus,
        physicalOccupancy,
        economicOccupancy,
        mrrActual,
        mrrPotential,
        perFacility,
      };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 2. Churn
  // ---------------------------------------------------------------------------
  async getChurn(
    tenantId: string,
    filters?: { from?: string; to?: string },
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<ChurnKpiDto> {
    // Una sola lectura de los contratos firmados; el cálculo por mes va en memoria.
    const { contracts, timezone } = await this.prisma.withTenant(
      async (tx) => ({
        timezone: await tenantTimezone(tx, tenantId),
        contracts: await tx.contract.findMany({
          where: { AND: [SIGNED_CONTRACT_WHERE, contractWhere(scope)] },
          select: LIFECYCLE_SELECT,
        }),
      }),
      tenantId,
    );
    const current = currentYearMonth(timezone);
    const curIdx = current.year * 12 + current.month - 1;
    let startIdx: number;
    let endIdx: number;
    if (filters?.from && filters?.to) {
      const from = parseYearMonth(filters.from, 'from');
      const to = parseYearMonth(filters.to, 'to');
      startIdx = Math.min(from.year * 12 + from.month - 1, to.year * 12 + to.month - 1);
      endIdx = Math.min(
        curIdx,
        Math.max(from.year * 12 + from.month - 1, to.year * 12 + to.month - 1),
      );
      if (startIdx > endIdx) startIdx = endIdx;
      if (endIdx - startIdx + 1 > MONTH_RANGE_MAX) startIdx = endIdx - (MONTH_RANGE_MAX - 1);
    } else {
      // Por defecto, los últimos 12 meses incluido el actual.
      endIdx = curIdx;
      startIdx = curIdx - 11;
    }

    const lives = contracts
      .map((c) => contractLifecycle(c))
      .filter((l): l is NonNullable<typeof l> => l !== null);

    const months: ChurnKpiDto['months'] = [];
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const year = Math.floor(idx / 12);
      const month = (idx % 12) + 1;
      const start = zonedMonthStart(year, month, timezone).getTime();
      const end = zonedMonthStart(year, month + 1, timezone).getTime();
      let activeAtStart = 0;
      let started = 0;
      let ended = 0;
      for (const l of lives) {
        const b = l.begin.getTime();
        const e = l.end?.getTime() ?? null;
        if (b < start && (e === null || e >= start)) activeAtStart += 1;
        if (b >= start && b < end) started += 1;
        // Cuenta también quien entra y se va el mismo mes; por eso la tasa va
        // sobre los activos al empezar más las altas del mes (no pasa de 100 %).
        if (e !== null && e >= start && e < end) ended += 1;
      }
      const base = activeAtStart + started;
      months.push({
        yearMonth: formatYearMonth(year, month),
        activeAtStart,
        started,
        ended,
        churnRate: base === 0 ? 0 : ended / base,
      });
    }
    return { months };
  }

  // ---------------------------------------------------------------------------
  // 3. Aging de facturas pendientes
  // ---------------------------------------------------------------------------
  async getAging(
    tenantId: string,
    atDate?: string,
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<AgingKpiDto> {
    return this.prisma.withTenant(async (tx) => {
      const at = atDate
        ? parseDate(atDate, 'atDate')
        : todayInTimezone(await tenantTimezone(tx, tenantId));
      const { buckets, overdue } = await receivables(tx, scope, at);
      return { buckets, totalOutstanding: overdue };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 4. Funnel de leads
  // ---------------------------------------------------------------------------
  async getLeadsFunnel(
    tenantId: string,
    filters?: { from?: string; to?: string },
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<LeadsFunnelKpiDto> {
    return this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const defaultTo = todayInTimezone(timezone);
      const defaultFrom = new Date(defaultTo.getTime() - 30 * 24 * 60 * 60 * 1000);
      const fromDate = filters?.from ? parseDate(filters.from, 'from') : defaultFrom;
      const toDay = filters?.to ? parseDate(filters.to, 'to') : defaultTo;
      // Los días se cortan en la hora del negocio (el «to» entero).
      const rangeWhere: Prisma.LeadWhereInput = {
        deletedAt: null,
        createdAt: {
          gte: zonedDayStart(dayKey(fromDate), timezone),
          lt: zonedNextDayStart(dayKey(toDay), timezone),
        },
        ...leadWhere(scope),
      };

      const [
        byStatus,
        reachedContacted,
        reachedQualified,
        bySourceRows,
        lostReasonRows,
        timingRows,
      ] = await Promise.all([
        tx.lead.groupBy({ by: ['status'], where: rangeWhere, _count: { _all: true } }),
        // Llegó a «contactado» aunque luego avanzara o se perdiera.
        tx.lead.count({
          where: {
            ...rangeWhere,
            AND: [
              {
                OR: [
                  { contactedAt: { not: null } },
                  { status: { in: ['contacted', 'qualified', 'won'] } },
                ],
              },
            ],
          },
        }),
        tx.lead.count({
          where: {
            ...rangeWhere,
            AND: [
              { OR: [{ qualifiedAt: { not: null } }, { status: { in: ['qualified', 'won'] } }] },
            ],
          },
        }),
        tx.lead.groupBy({ by: ['source'], where: rangeWhere, _count: { _all: true } }),
        tx.lead.groupBy({
          by: ['lostReasonCode'],
          where: { ...rangeWhere, status: 'lost' },
          _count: { _all: true },
        }),
        tx.lead.findMany({
          where: {
            ...rangeWhere,
            OR: [{ contactedAt: { not: null } }, { wonAt: { not: null } }],
          },
          select: { createdAt: true, contactedAt: true, wonAt: true },
        }),
      ]);

      const of = (status: string) => byStatus.find((r) => r.status === status)?._count._all ?? 0;
      const totals = {
        new: of('new'),
        contacted: of('contacted'),
        qualified: of('qualified'),
        won: of('won'),
        lost: of('lost'),
      };
      const total = byStatus.reduce((sum, r) => sum + r._count._all, 0);
      const reached = {
        contacted: reachedContacted,
        qualified: reachedQualified,
        won: totals.won,
      };

      const hours = (from: Date, to: Date) =>
        Math.max(0, to.getTime() - from.getTime()) / 3_600_000;
      const responses = timingRows
        .filter((r) => r.contactedAt)
        .map((r) => hours(r.createdAt, r.contactedAt!));
      const wins = timingRows.filter((r) => r.wonAt).map((r) => hours(r.createdAt, r.wonAt!) / 24);
      const medianOf = (list: number[]) => {
        const m = median(list);
        return m === null ? null : Math.round(m * 10) / 10;
      };

      return {
        totals,
        reached,
        total,
        timing: {
          firstResponseHours: medianOf(responses),
          responded: responses.length,
          daysToWin: medianOf(wins),
        },
        from: fromDate.toISOString().slice(0, 10),
        to: toDay.toISOString().slice(0, 10),
        conversion: {
          newToContacted: total === 0 ? 0 : reached.contacted / total,
          contactedToQualified: reached.contacted === 0 ? 0 : reached.qualified / reached.contacted,
          qualifiedToWon: reached.qualified === 0 ? 0 : reached.won / reached.qualified,
        },
        bySource: bySourceRows
          .map((r) => ({ source: r.source as string, count: r._count._all }))
          .sort((a, b) => b.count - a.count),
        lostReasons: lostReasonRows
          .map((r) => ({ reason: r.lostReasonCode ?? 'unknown', count: r._count._all }))
          .sort((a, b) => b.count - a.count),
      };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 4b. Tracking de campañas (UTM): conversión por origen/campaña
  // ---------------------------------------------------------------------------

  /**
   * Leads con UTM agrupados por (origen, campaña) con su tasa de conversión a
   * `won`. Permite ver qué canal/campaña capta y cuál convierte mejor.
   */
  async getLeadsUtm(
    tenantId: string,
    filters?: { from?: string; to?: string },
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<LeadsUtmKpiDto> {
    const from = filters?.from ? parseDate(filters.from, 'from') : null;
    const to = filters?.to ? parseDate(filters.to, 'to') : null;

    return this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const createdAt: Prisma.DateTimeFilter = {};
      if (from) createdAt.gte = zonedDayStart(dayKey(from), timezone);
      // `to` inclusivo: hasta el final de ese día en la hora del negocio.
      if (to) createdAt.lt = zonedNextDayStart(dayKey(to), timezone);
      const where: Prisma.LeadWhereInput = {
        deletedAt: null,
        AND: [
          { OR: [{ utmSource: { not: null } }, { utmCampaign: { not: null } }] },
          leadWhere(scope),
        ],
        ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
      };
      const [totals, wons] = await Promise.all([
        tx.lead.groupBy({ by: ['utmSource', 'utmCampaign'], where, _count: { _all: true } }),
        tx.lead.groupBy({
          by: ['utmSource', 'utmCampaign'],
          where: { ...where, status: 'won' },
          _count: { _all: true },
        }),
      ]);
      const wonMap = new Map(
        wons.map((w) => [`${w.utmSource ?? ''}|${w.utmCampaign ?? ''}`, w._count._all]),
      );
      const rows = totals
        .map((t) => {
          const total = t._count._all;
          const won = wonMap.get(`${t.utmSource ?? ''}|${t.utmCampaign ?? ''}`) ?? 0;
          return {
            source: t.utmSource ?? '(directo)',
            campaign: t.utmCampaign ?? '(sin campaña)',
            total,
            won,
            conversionRate: total > 0 ? won / total : 0,
          };
        })
        .sort((a, b) => b.total - a.total);
      return { rows, totalTracked: rows.reduce((s, r) => s + r.total, 0) };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 4c. Rendimiento de la web (Web Premium): leads → contrato → MRR
  // ---------------------------------------------------------------------------

  /**
   * Cuánto genera la web pública: leads captados por sus fuentes (`web` =
   * formulario de contacto, `widget` = embebido), cuántos acaban en contrato y el
   * MRR (€/mes) de los contratos vivos originados por esos leads. Por defecto los
   * últimos 90 días.
   */
  async getWebPerformance(
    tenantId: string,
    filters?: { from?: string; to?: string },
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<WebPerformanceDto> {
    const fromParam = filters?.from ? parseDate(filters.from, 'from') : null;
    const toParam = filters?.to ? parseDate(filters.to, 'to') : null;

    const WEB_SOURCES: { source: string; label: string }[] = [
      { source: 'web', label: 'Formulario de la web' },
      { source: 'widget', label: 'Widget embebido' },
    ];
    const sourceKeys = WEB_SOURCES.map((s) => s.source);

    return this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const today = todayInTimezone(timezone);
      const fromDate = fromParam ?? new Date(today.getTime() - 90 * 24 * 60 * 60 * 1000);
      const toDay = toParam ?? today;
      const leads = await tx.lead.findMany({
        where: {
          deletedAt: null,
          source: { in: sourceKeys },
          createdAt: {
            gte: zonedDayStart(dayKey(fromDate), timezone),
            lt: zonedNextDayStart(dayKey(toDay), timezone),
          },
          ...leadWhere(scope),
        },
        select: {
          source: true,
          status: true,
          // Una reserva online sin pagar o de un inquilino de prueba no es una venta.
          convertedContract: {
            select: {
              ...MONTHLY_FEE_SELECT,
              status: true,
              id: true,
            },
          },
        },
      });
      const realIds = new Set(
        (
          await tx.contract.findMany({
            where: {
              AND: [
                SIGNED_CONTRACT_WHERE,
                {
                  id: {
                    in: leads.flatMap((l) => (l.convertedContract ? [l.convertedContract.id] : [])),
                  },
                },
              ],
            },
            select: { id: true },
          })
        ).map((c) => c.id),
      );

      const acc = new Map<string, { leads: number; won: number; mrr: number }>();
      for (const key of sourceKeys) acc.set(key, { leads: 0, won: 0, mrr: 0 });
      for (const l of leads) {
        const bucket = acc.get(l.source) ?? { leads: 0, won: 0, mrr: 0 };
        bucket.leads += 1;
        const contract =
          l.convertedContract && realIds.has(l.convertedContract.id) ? l.convertedContract : null;
        // «Ganado» = con un contrato de verdad (firmado y, si era online, pagado).
        // Las cuotas solo cuentan contratos vivos, con su descuento.
        if (contract) bucket.won += 1;
        if (contract && (contract.status === 'active' || contract.status === 'ending')) {
          bucket.mrr += monthlyFee(contract);
        }
        acc.set(l.source, bucket);
      }

      const bySource = WEB_SOURCES.map((s) => {
        const b = acc.get(s.source)!;
        return {
          source: s.source,
          label: s.label,
          leads: b.leads,
          won: b.won,
          mrr: Math.round(b.mrr * 100) / 100,
        };
      });
      const totalLeads = bySource.reduce((s, r) => s + r.leads, 0);
      const totalWon = bySource.reduce((s, r) => s + r.won, 0);
      const totalMrr = bySource.reduce((s, r) => s + r.mrr, 0);

      return {
        from: dayKey(fromDate),
        to: dayKey(toDay),
        totalLeads,
        totalWon,
        conversionRate: totalLeads > 0 ? totalWon / totalLeads : 0,
        totalMrr: Math.round(totalMrr * 100) / 100,
        bySource,
      };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 5. Inquilinos (recuentos)
  // ---------------------------------------------------------------------------
  async getCustomerStats(
    tenantId: string,
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<CustomerStatsKpiDto> {
    // Con local: los inquilinos que tienen (o tuvieron) algún contrato en él.
    const inScope: Prisma.CustomerWhereInput = scope.ids
      ? { contracts: { some: contractWhere(scope) } }
      : {};

    return this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const { year, month } = currentYearMonth(timezone);
      const [total, withActiveContract, newThisMonth] = await Promise.all([
        tx.customer.count({
          where: {
            deletedAt: null,
            isTest: false,
            ownerId: null,
            platformTenantId: null,
            ...inScope,
          },
        }),
        tx.customer.count({
          where: {
            deletedAt: null,
            contracts: { some: { AND: [LIVE_CONTRACT_WHERE, contractWhere(scope)] } },
          },
        }),
        newCustomers(
          tx,
          scope,
          zonedMonthStart(year, month, timezone),
          zonedMonthStart(year, month + 1, timezone),
        ),
      ]);
      return { total, withActiveContract, newThisMonth };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 5b. Ingresos por mes (facturado vs cobrado, histórico)
  // ---------------------------------------------------------------------------

  /**
   * Serie de los últimos `months` meses con lo **facturado** (facturas emitidas
   * en el mes, por fecha de emisión, estados no borrador/anulada) y lo
   * **cobrado** (pagos con éxito en el mes, por fecha de cobro). Permite ver la
   * tendencia y comparar meses (lo que el Resumen no muestra: solo el mes actual).
   */
  async getMonthlyRevenue(
    tenantId: string,
    opts: { months?: number; from?: string; to?: string } = {},
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<MonthlyRevenueKpiDto> {
    const { list, invoices, payments, timezone } = await this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const current = currentYearMonth(timezone);
      // Lista de meses (más antiguo → actual): rango from/to o últimos N.
      const list = resolveMonthList(opts, current.year * 12 + current.month - 1);
      const first = list[0]!;
      const last = list[list.length - 1]!;
      const [invoices, payments] = await Promise.all([
        tx.invoice.findMany({
          where: invoicedWhere(
            scope,
            monthStartUtc(first.year, first.month),
            nextMonthStartUtc(last.year, last.month),
          ),
          select: INVOICED_SELECT,
        }),
        tx.payment.findMany({
          where: collectedWhere(
            scope,
            zonedMonthStart(first.year, first.month, timezone),
            zonedMonthStart(last.year, last.month + 1, timezone),
          ),
          select: { paidAt: true, amount: true, refundedAmount: true },
        }),
      ]);
      return { list, invoices, payments, timezone };
    }, tenantId);

    const invoicedByKey = new Map<string, number>();
    for (const inv of invoices) {
      if (!inv.issueDate) continue;
      const key = formatYearMonth(inv.issueDate.getUTCFullYear(), inv.issueDate.getUTCMonth() + 1);
      invoicedByKey.set(key, (invoicedByKey.get(key) ?? 0) + invoicedAmount(inv));
    }
    const collectedByKey = new Map<string, number>();
    for (const p of payments) {
      if (!p.paidAt) continue;
      const key = zonedMonthKey(p.paidAt, timezone);
      collectedByKey.set(
        key,
        (collectedByKey.get(key) ?? 0) + Number(p.amount) - Number(p.refundedAmount),
      );
    }

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const MONTHS_ES = [
      'ene',
      'feb',
      'mar',
      'abr',
      'may',
      'jun',
      'jul',
      'ago',
      'sep',
      'oct',
      'nov',
      'dic',
    ];
    const points = list.map(({ year, month, key }) => ({
      yearMonth: key,
      label: `${MONTHS_ES[month - 1]} ${(year % 100).toString().padStart(2, '0')}`,
      invoiced: round2(invoicedByKey.get(key) ?? 0),
      collected: round2(collectedByKey.get(key) ?? 0),
    }));
    return { points };
  }

  // ---------------------------------------------------------------------------
  // 6. Revenue management (RevPAU, length-of-stay, LTV)
  // ---------------------------------------------------------------------------
  async getRevenue(
    tenantId: string,
    scope: AnalyticsScope = ALL_FACILITIES,
  ): Promise<RevenueKpiDto> {
    return this.prisma.withTenant(async (tx) => {
      const [counts, live, contracts, ltvRows] = await Promise.all([
        unitCounts(tx, scope),
        liveMrr(tx, scope),
        tx.contract.findMany({
          where: { AND: [SIGNED_CONTRACT_WHERE, contractWhere(scope)] },
          select: LIFECYCLE_SELECT,
        }),
        // Lo cobrado de verdad a cada inquilino, neto de devoluciones (sin abonos,
        // retenciones ni la fianza aplicada).
        tx.payment.groupBy({
          by: ['customerId'],
          where: {
            customerId: { not: null },
            status: { in: ['succeeded', 'partially_refunded', 'refunded'] },
            methodType: CASH_METHOD_WHERE,
            // También lo cobrado de sus saldos anteriores (dinero que ha entrado).
            invoice: { kind: RECEIVABLE_KIND, deletedAt: null, ...invoiceWhere(scope) },
          },
          _sum: { amount: true, refundedAmount: true },
        }),
      ]);

      const totalUnits = counts.total;
      const occupiedUnits = counts.occupied;
      const mrr = live.mrr;
      const revPau = totalUnits > 0 ? mrr / totalUnits : 0;

      // Estancia: de la firma (o el inicio) a la baja; los vivos, hasta hoy.
      const now = Date.now();
      const stayDays = contracts
        .map((c) => contractLifecycle(c))
        .filter((l): l is NonNullable<typeof l> => l !== null)
        .map((l) => Math.max(0, ((l.end?.getTime() ?? now) - l.begin.getTime()) / 86_400_000));
      const avgLengthOfStayDays =
        stayDays.length > 0 ? stayDays.reduce((a, b) => a + b, 0) / stayDays.length : 0;

      const ltvs = ltvRows
        .map((r) => Number(r._sum.amount ?? 0) - Number(r._sum.refundedAmount ?? 0))
        .filter((v) => v > 0);
      const avgCustomerLtv = ltvs.length > 0 ? ltvs.reduce((a, b) => a + b, 0) / ltvs.length : 0;

      return {
        mrr,
        totalUnits,
        occupiedUnits,
        revPau: Math.round(revPau * 100) / 100,
        avgLengthOfStayDays: Math.round(avgLengthOfStayDays),
        avgCustomerLtv: Math.round(avgCustomerLtv * 100) / 100,
      };
    }, tenantId);
  }

  // ---------------------------------------------------------------------------
  // 4d. Checklist de SEO on-page: agrega señales ya existentes en una vista
  // única accionable. No es gated por `web_premium` — los tenants base ven
  // sus 5 checks alcanzables + un upsell si aún no tienen la feature.
  // ---------------------------------------------------------------------------

  private async hasWebPremium(tenantId: string): Promise<boolean> {
    const [subscription, overrides] = await Promise.all([
      this.admin.tenantSubscription.findUnique({
        where: { tenantId },
        include: { plan: { select: { slug: true, tenantFeatures: true } } },
      }),
      this.admin.tenantFeatureOverride.findMany({
        where: { tenantId, ...liveOverrideWhere() },
        select: { feature: true, enabled: true },
      }),
    ]);
    const base = subscription ? resolvePlanFeatures(subscription.plan) : [];
    const features = effectiveFeaturesFromList(
      base,
      overrides as { feature: TenantFeature; enabled: boolean }[],
    );
    return features.includes('web_premium');
  }

  async getSeoChecklist(tenantId: string): Promise<SeoChecklistDto> {
    const [hasWebPremium, tenant, facilities, faqCount, testimonialCount, blogCount] =
      await Promise.all([
        this.hasWebPremium(tenantId),
        this.admin.tenant.findUnique({
          where: { id: tenantId },
          select: { webHeadline: true, webSections: true, googleReviewUrl: true },
        }),
        this.prisma.withTenant(
          (tx) =>
            tx.facility.findMany({
              where: { tenantId, deletedAt: null, isActive: true },
              select: {
                openingHours: true,
                images: true,
                address: true,
                latitude: true,
                contactPhone: true,
              },
            }),
          tenantId,
        ),
        this.prisma.withTenant(
          (tx) => tx.faqEntry.count({ where: { tenantId, isPublished: true } }),
          tenantId,
        ),
        this.prisma.withTenant(
          (tx) =>
            tx.review.count({
              where: {
                tenantId,
                status: 'submitted',
                publishedOnWeb: true,
                comment: { not: null },
              },
            }),
          tenantId,
        ),
        this.prisma.withTenant(
          (tx) => tx.blogPost.count({ where: { tenantId, isPublished: true } }),
          tenantId,
        ),
      ]);

    const facilityCount = facilities.length;
    const withoutHours = facilities.filter(
      (f) => !Object.values((f.openingHours as Record<string, unknown>) ?? {}).some(Boolean),
    ).length;
    const withoutImages = facilities.filter((f) => f.images.length === 0).length;
    const withoutAddress = facilities.filter((f) => !f.address && f.latitude == null).length;
    const withoutPhone = facilities.filter((f) => !f.contactPhone).length;

    const perFacilityDetail = (missing: number): string | null => {
      if (facilityCount === 0) return 'Añade tu primer local';
      if (missing === 0) return null;
      return `${missing} de ${facilityCount} locales sin completar`;
    };

    const base: SeoChecklistItemDto[] = [
      {
        id: 'opening_hours',
        label: 'Horario de apertura configurado',
        description: 'Muestra "Abierto ahora" en la web y evita horarios ambiguos en Google.',
        done: facilityCount > 0 && withoutHours === 0,
        detail: perFacilityDetail(withoutHours),
        href: '/facilities',
      },
      {
        id: 'facility_images',
        label: 'Fotos del local subidas',
        description:
          'Las páginas con fotos reales convierten más y refuerzan el SelfStorage schema.',
        done: facilityCount > 0 && withoutImages === 0,
        detail: perFacilityDetail(withoutImages),
        href: '/facilities',
      },
      {
        id: 'facility_address',
        label: 'Dirección o coordenadas del local',
        description: 'Necesario para el mapa embebido y para el SEO local (NAP consistency).',
        done: facilityCount > 0 && withoutAddress === 0,
        detail: perFacilityDetail(withoutAddress),
        href: '/facilities',
      },
      {
        id: 'facility_contact',
        label: 'Teléfono de contacto',
        description:
          'Activa el botón de WhatsApp y es obligatorio para un negocio local de confianza.',
        done: facilityCount > 0 && withoutPhone === 0,
        detail: perFacilityDetail(withoutPhone),
        href: '/facilities',
      },
      {
        id: 'google_review_link',
        label: 'Enlace a reseñas de Google',
        description: 'Muestra la insignia de reseñas en la web pública (confianza + SEO local).',
        done: !!tenant?.googleReviewUrl,
        detail: null,
        href: '/reviews',
      },
    ];

    const premium: SeoChecklistItemDto[] = [
      {
        id: 'custom_headline',
        label: 'Titular propio de la web',
        description: 'Sustituye el titular genérico por uno que describa tu negocio y tu zona.',
        done: !!tenant?.webHeadline?.trim(),
        detail: null,
        href: '/settings/web',
      },
      {
        id: 'faq_published',
        label: 'Preguntas frecuentes publicadas',
        description:
          'Alimenta el JSON-LD FAQPage: puede generar resultados enriquecidos en Google.',
        done: faqCount > 0,
        detail: null,
        href: '/settings/faq',
      },
      {
        id: 'testimonials_section',
        label: 'Sección de testimonios activa y con contenido',
        description:
          'Las opiniones que publicas en la web dan a Google la valoración media de tu negocio.',
        done:
          !!(tenant?.webSections as { testimonials?: boolean } | null)?.testimonials &&
          testimonialCount > 0,
        detail: null,
        href: '/settings/web',
      },
      {
        id: 'contact_form',
        label: 'Formulario de contacto activo',
        description: 'Captura leads de quien no reserva a la primera.',
        done: !!(tenant?.webSections as { contact?: boolean } | null)?.contact,
        detail: null,
        href: '/settings/web',
      },
      {
        id: 'blog_active',
        label: 'Al menos una entrada de blog publicada',
        description:
          'Contenido propio indexable — la principal palanca de tráfico orgánico a medio plazo.',
        done: blogCount > 0,
        detail: null,
        href: '/settings/blog',
      },
    ];

    return {
      hasWebPremium,
      base,
      premium,
      baseScore: { done: base.filter((i) => i.done).length, total: base.length },
      premiumScore: { done: premium.filter((i) => i.done).length, total: premium.length },
    };
  }
}
