import { Injectable } from '@nestjs/common';
import {
  coveredOn,
  insuranceCoverage,
  type InsuranceCoverage,
  insuranceMonthBounds,
  type InsuredUnitDto,
  type InsuredUnitsDto,
  summarizeInsuranceMonth,
  type InsuranceMonthSummary,
} from '@storageos/shared';

import { todayInTimezone } from '../../common/format';
import { insensitiveContains } from '../../common/insensitive-match';
import { STARTED_CONTRACT_WHERE } from '../../common/pre-opening';
import {
  type AnalyticsScope,
  contractWhere,
  REAL_CONTRACT_WHERE,
} from '../analytics/analytics-scope';
import { invoicedWhere } from '../analytics/business-metrics';
import { PrismaService } from '../database/prisma.service';

import type { Prisma } from '@storageos/database';

const DAY = 86_400_000;

/** Las líneas de seguro de una factura (como `conceptOf` de Analítica). */
const INSURANCE_LINE_WHERE: Prisma.InvoiceItemWhereInput = {
  OR: [
    { description: insensitiveContains('protecci') },
    { description: insensitiveContains('seguro') },
  ],
};

const PERIOD_SELECT = {
  id: true,
  contractId: true,
  planName: true,
  monthlyPremium: true,
  coverageAmount: true,
  taxRate: true,
  startsOn: true,
  endsOn: true,
  startsWithContract: true,
  contract: {
    select: {
      id: true,
      contractNumber: true,
      status: true,
      startDate: true,
      endDate: true,
      endedAt: true,
      cancelledAt: true,
      firstPaymentDeadline: true,
      customerId: true,
      customer: {
        select: { customerType: true, firstName: true, lastName: true, companyName: true },
      },
      unit: {
        select: { id: true, code: true, facilityId: true, facility: { select: { name: true } } },
      },
    },
  },
} as const satisfies Prisma.ContractInsurancePeriodSelect;

type PeriodRow = Prisma.ContractInsurancePeriodGetPayload<{ select: typeof PERIOD_SELECT }>;

export interface InsuranceLineItem {
  contractId: string;
  contractNumber: string;
  customerId: string;
  customerName: string;
  unitId: string;
  unitCode: string;
  facilityId: string;
  facilityName: string;
  planName: string;
  coverageAmount: number;
  monthlyPremium: number;
  taxRate: number;
  from: string;
  to: string | null;
}

export interface InsuranceMonthReport {
  month: string;
  summary: InsuranceMonthSummary<InsuranceLineItem>;
  byPlan: {
    planName: string;
    contracts: number;
    days: number;
    accruedCents: number;
    vatCents: number;
  }[];
  /** Facturado por seguro en el mes (líneas «Protección de contenido…»). */
  billed: { baseCents: number; vatCents: number; totalCents: number; lines: number };
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function customerName(c: PeriodRow['contract']['customer']): string {
  if (c.customerType === 'business') return c.companyName ?? 'Empresa';
  return [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || 'Cliente';
}

/**
 * Seguros de los contratos: quién está asegurado en una fecha y el resumen de
 * un mes. Solo cuentan contratos firmados y empezados (sin reservas sin pagar
 * ni el inquilino de prueba), recortados a sus fechas.
 */
@Injectable()
export class InsuranceReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private contractFilter(scope: AnalyticsScope): Prisma.ContractWhereInput {
    return {
      deletedAt: null,
      signedAt: { not: null },
      ...REAL_CONTRACT_WHERE,
      ...contractWhere(scope),
      AND: [
        STARTED_CONTRACT_WHERE,
        // Una reserva online firmada que se canceló sin pagar no llegó a empezar.
        { NOT: { status: 'cancelled', firstPaymentDeadline: { not: null } } },
      ],
    };
  }

  private coverage(row: PeriodRow, timezone: string): InsuranceCoverage | null {
    const c = row.contract;
    let endDate: string | null = null;
    if (c.status === 'ended' || c.status === 'cancelled') {
      const when =
        c.status === 'ended' ? (c.endedAt ?? c.cancelledAt) : (c.cancelledAt ?? c.endedAt);
      endDate = c.endDate
        ? ymd(c.endDate)
        : when
          ? ymd(todayInTimezone(timezone, when))
          : ymd(c.startDate);
    }
    return insuranceCoverage(
      {
        startsOn: ymd(row.startsOn),
        endsOn: row.endsOn ? ymd(row.endsOn) : null,
        startsWithContract: row.startsWithContract,
      },
      { startDate: ymd(c.startDate), endDate },
    );
  }

  private item(row: PeriodRow, cov: InsuranceCoverage): InsuranceLineItem {
    const c = row.contract;
    return {
      contractId: c.id,
      contractNumber: c.contractNumber,
      customerId: c.customerId,
      customerName: customerName(c.customer),
      unitId: c.unit.id,
      unitCode: c.unit.code,
      facilityId: c.unit.facilityId,
      facilityName: c.unit.facility.name,
      planName: row.planName,
      coverageAmount: Number(row.coverageAmount),
      monthlyPremium: Number(row.monthlyPremium),
      taxRate: Number(row.taxRate),
      from: cov.from,
      to: cov.to,
    };
  }

  /** Unidades con seguro en un día (`YYYY-MM-DD`; por defecto, hoy). */
  async insuredAt(
    tenantId: string,
    scope: AnalyticsScope,
    timezone: string,
    atDate?: string,
  ): Promise<InsuredUnitsDto> {
    const today = ymd(todayInTimezone(timezone));
    const at = !atDate || atDate > today ? today : atDate;
    const atDay = new Date(`${at}T00:00:00Z`);
    const rows = await this.prisma.withTenant(
      (tx) =>
        tx.contractInsurancePeriod.findMany({
          where: {
            OR: [{ startsOn: { lte: atDay } }, { startsWithContract: true }],
            AND: [{ OR: [{ endsOn: null }, { endsOn: { gte: atDay } }] }],
            contract: this.contractFilter(scope),
          },
          select: PERIOD_SELECT,
        }),
      tenantId,
    );
    const items: InsuredUnitDto[] = [];
    for (const row of rows) {
      const cov = this.coverage(row, timezone);
      if (!cov || !coveredOn(cov, at)) continue;
      const it = this.item(row, cov);
      items.push({
        contractId: it.contractId,
        contractNumber: it.contractNumber,
        customerId: it.customerId,
        customerName: it.customerName,
        unitId: it.unitId,
        unitCode: it.unitCode,
        facilityId: it.facilityId,
        facilityName: it.facilityName,
        planName: it.planName,
        coverageAmount: it.coverageAmount,
        monthlyPremium: it.monthlyPremium,
        taxRate: it.taxRate,
        monthlyPremiumWithVat: Math.round(it.monthlyPremium * 100 * (1 + it.taxRate / 100)) / 100,
        since: it.from,
      });
    }
    items.sort(
      (a, b) =>
        a.facilityName.localeCompare(b.facilityName, 'es') ||
        a.unitCode.localeCompare(b.unitCode, 'es', { numeric: true }),
    );
    const cents = (n: number) => Math.round(n * 100);
    return {
      atDate: at,
      items,
      totals: {
        contracts: items.length,
        monthlyPremium: items.reduce((s, i) => s + cents(i.monthlyPremium), 0) / 100,
        monthlyPremiumWithVat: items.reduce((s, i) => s + cents(i.monthlyPremiumWithVat), 0) / 100,
        coverageAmount: items.reduce((s, i) => s + cents(i.coverageAmount), 0) / 100,
      },
    };
  }

  /** Resumen de un mes (`YYYY-MM`): asegurados, altas, bajas, días, primas y facturado. */
  async month(
    tenantId: string,
    scope: AnalyticsScope,
    timezone: string,
    month: string,
  ): Promise<InsuranceMonthReport> {
    const { first, last } = insuranceMonthBounds(month);
    const firstDay = new Date(`${first}T00:00:00Z`);
    const lastDay = new Date(`${last}T00:00:00Z`);
    const { rows, billedLines } = await this.prisma.withTenant(async (tx) => {
      // Contratos con algún periodo que puede tocar el mes; luego todos sus
      // periodos (para distinguir un cambio de plan de una baja y un alta).
      const touching = await tx.contractInsurancePeriod.findMany({
        where: {
          OR: [{ startsOn: { lte: lastDay } }, { startsWithContract: true }],
          AND: [
            { OR: [{ endsOn: null }, { endsOn: { gte: new Date(firstDay.getTime() - DAY) } }] },
          ],
          contract: this.contractFilter(scope),
        },
        select: { contractId: true },
        distinct: ['contractId'],
      });
      const rows = touching.length
        ? await tx.contractInsurancePeriod.findMany({
            where: { contractId: { in: touching.map((t) => t.contractId) } },
            select: PERIOD_SELECT,
          })
        : [];
      const billedLines = await tx.invoiceItem.findMany({
        where: {
          ...INSURANCE_LINE_WHERE,
          invoice: invoicedWhere(scope, firstDay, new Date(lastDay.getTime() + DAY)),
        },
        select: {
          total: true,
          taxAmount: true,
          invoice: {
            select: {
              correctionMethod: true,
              rectifiesInvoice: {
                select: {
                  id: true,
                  items: {
                    where: INSURANCE_LINE_WHERE,
                    select: { total: true, taxAmount: true },
                  },
                },
              },
            },
          },
        },
      });
      return { rows, billedLines };
    }, tenantId);

    const input = [];
    for (const row of rows) {
      const cov = this.coverage(row, timezone);
      if (!cov) continue;
      input.push({
        contractId: row.contractId,
        coverage: cov,
        monthlyPremium: Number(row.monthlyPremium),
        taxRate: Number(row.taxRate),
        item: this.item(row, cov),
      });
    }
    const summary = summarizeInsuranceMonth(input, month);

    const plans = new Map<
      string,
      { contracts: Set<string>; days: number; accruedCents: number; vatCents: number }
    >();
    for (const l of summary.lines) {
      const p = plans.get(l.item.planName) ?? {
        contracts: new Set<string>(),
        days: 0,
        accruedCents: 0,
        vatCents: 0,
      };
      p.contracts.add(l.item.contractId);
      p.days += l.days;
      p.accruedCents += l.accruedCents;
      p.vatCents += l.vatCents;
      plans.set(l.item.planName, p);
    }

    // Una sustitutiva cuenta solo la diferencia con la sustituida (como en los libros).
    let baseCents = 0;
    let vatCents = 0;
    const substituted = new Set<string>();
    for (const line of billedLines) {
      baseCents += Math.round((Number(line.total) - Number(line.taxAmount)) * 100);
      vatCents += Math.round(Number(line.taxAmount) * 100);
      const original = line.invoice.rectifiesInvoice;
      if (
        line.invoice.correctionMethod === 'by_substitution' &&
        original &&
        !substituted.has(original.id)
      ) {
        substituted.add(original.id);
        for (const o of original.items) {
          baseCents -= Math.round((Number(o.total) - Number(o.taxAmount)) * 100);
          vatCents -= Math.round(Number(o.taxAmount) * 100);
        }
      }
    }

    return {
      month,
      summary,
      byPlan: [...plans.entries()]
        .map(([planName, p]) => ({
          planName,
          contracts: p.contracts.size,
          days: p.days,
          accruedCents: p.accruedCents,
          vatCents: p.vatCents,
        }))
        .sort((a, b) => a.planName.localeCompare(b.planName, 'es')),
      billed: {
        baseCents,
        vatCents,
        totalCents: baseCents + vatCents,
        lines: billedLines.length,
      },
    };
  }
}
