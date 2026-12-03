import { Injectable } from '@nestjs/common';
import { INSURANCE_MOVEMENT_LABELS } from '@storageos/shared';

import { tenantHasFeature } from '../../../common/tenant-features';
import { PrismaAdminService } from '../../database/prisma-admin.service';
import { InsuranceReportsService } from '../../insurance/insurance-reports.service';

import { dayLabel, dayParam, eur, monthRange } from './report-helpers';

import type { ReportGenerator, ReportGeneratorContext, ReportResult } from './types';

const FORMATS = ['pdf', 'xlsx'] as const as ('pdf' | 'xlsx')[];

/** Solo se ofrecen a quien tiene seguros (o los tuvo: el historial sigue). */
async function insuranceOptions(
  admin: PrismaAdminService,
  tenantId: string,
): Promise<Record<string, never> | null> {
  if (await tenantHasFeature(admin, tenantId, 'insurance')) return {};
  const any = await admin.contractInsurancePeriod.count({ where: { tenantId }, take: 1 });
  return any > 0 ? {} : null;
}

/** Unidades aseguradas en un día: plan, cobertura y prima de cada una. */
@Injectable()
export class InsuredUnitsGenerator implements ReportGenerator {
  readonly code = 'insured_units';
  readonly name = 'Unidades con seguro';
  readonly description =
    'Cada unidad asegurada en una fecha: local, inquilino, contrato, plan, cobertura y prima al mes con y sin IVA, desde cuándo, y los totales.';
  readonly formats = FORMATS;
  readonly requires = ['contracts:read', 'insurance:read'] as const as [
    'contracts:read',
    'insurance:read',
  ];
  readonly byFacility = true;
  readonly paramsSchema = {
    atDate: { label: 'A fecha (vacío = hoy)', type: 'date' as const, required: false },
  };

  constructor(
    private readonly insurance: InsuranceReportsService,
    private readonly admin: PrismaAdminService,
  ) {}

  validate(params: Record<string, unknown>): void {
    if (params.atDate) dayParam(params.atDate, 'A fecha');
  }

  loadOptions(tenantId: string) {
    return insuranceOptions(this.admin, tenantId);
  }

  async run(ctx: ReportGeneratorContext): Promise<ReportResult> {
    const atDate = ctx.params.atDate
      ? dayParam(ctx.params.atDate, 'A fecha').toISOString().slice(0, 10)
      : undefined;
    const data = await this.insurance.insuredAt(ctx.tenantId, ctx.scope, ctx.timezone, atDate);
    return {
      title: 'Unidades con seguro',
      subtitle: `A ${dayLabel(data.atDate)}`,
      generatedAt: new Date(),
      timezone: ctx.timezone,
      columns: [
        { key: 'facility', label: 'Local', width: 18 },
        { key: 'unit', label: 'Unidad', width: 10 },
        { key: 'customer', label: 'Inquilino', width: 26 },
        { key: 'contract', label: 'Contrato', width: 16 },
        { key: 'plan', label: 'Plan', width: 20 },
        { key: 'coverage', label: 'Cobertura', type: 'currency', align: 'right' },
        { key: 'premium', label: 'Prima/mes sin IVA', type: 'currency', align: 'right' },
        { key: 'premiumVat', label: 'Prima/mes con IVA', type: 'currency', align: 'right' },
        { key: 'since', label: 'Desde', width: 12 },
      ],
      rows: data.items.map((i) => ({
        facility: i.facilityName,
        unit: i.unitCode,
        customer: i.customerName,
        contract: i.contractNumber,
        plan: i.planName,
        coverage: i.coverageAmount,
        premium: i.monthlyPremium,
        premiumVat: i.monthlyPremiumWithVat,
        since: dayLabel(i.since),
      })),
      summary: [
        { label: 'Unidades aseguradas', value: String(data.totals.contracts) },
        { label: 'Primas al mes sin IVA', value: eur(data.totals.monthlyPremium) },
        { label: 'Primas al mes con IVA', value: eur(data.totals.monthlyPremiumWithVat) },
        { label: 'Cobertura total', value: eur(data.totals.coverageAmount) },
      ],
    };
  }
}

/** El mes de los seguros: asegurados, altas, bajas, días, primas y lo facturado. */
@Injectable()
export class InsuranceMonthGenerator implements ReportGenerator {
  readonly code = 'insurance_month';
  readonly name = 'Resumen mensual de seguros';
  readonly description =
    'Los seguros de un mes unidad a unidad: días cubiertos, altas, bajas y cambios de plan, la prima del mes según los días, el total por plan y lo facturado por seguro.';
  readonly formats = FORMATS;
  readonly requires = ['contracts:read', 'insurance:read', 'invoices:read'] as const as [
    'contracts:read',
    'insurance:read',
    'invoices:read',
  ];
  readonly byFacility = true;
  readonly paramsSchema = {
    month: { label: 'Mes', type: 'period' as const, required: true },
  };

  constructor(
    private readonly insurance: InsuranceReportsService,
    private readonly admin: PrismaAdminService,
  ) {}

  validate(params: Record<string, unknown>): void {
    monthRange(params.month, 'Mes');
  }

  loadOptions(tenantId: string) {
    return insuranceOptions(this.admin, tenantId);
  }

  async run(ctx: ReportGeneratorContext): Promise<ReportResult> {
    const { key, label } = monthRange(ctx.params.month, 'Mes');
    const report = await this.insurance.month(ctx.tenantId, ctx.scope, ctx.timezone, key);
    const s = report.summary;
    const money = (cents: number) => eur(cents / 100);
    return {
      title: 'Resumen mensual de seguros',
      subtitle: label.charAt(0).toUpperCase() + label.slice(1),
      generatedAt: new Date(),
      timezone: ctx.timezone,
      columns: [
        { key: 'facility', label: 'Local', width: 16 },
        { key: 'unit', label: 'Unidad', width: 9 },
        { key: 'customer', label: 'Inquilino', width: 22 },
        { key: 'contract', label: 'Contrato', width: 15 },
        { key: 'plan', label: 'Plan', width: 16 },
        { key: 'from', label: 'Desde', width: 11 },
        { key: 'to', label: 'Hasta', width: 11 },
        { key: 'days', label: 'Días', type: 'number', align: 'right' },
        { key: 'movement', label: 'Movimiento', width: 18 },
        { key: 'premium', label: 'Prima/mes', type: 'currency', align: 'right' },
        { key: 'accrued', label: 'Prima del mes', type: 'currency', align: 'right' },
        { key: 'vat', label: 'IVA', type: 'currency', align: 'right' },
        { key: 'accruedVat', label: 'Con IVA', type: 'currency', align: 'right' },
      ],
      rows: [...s.lines]
        .sort(
          (a, b) =>
            a.item.facilityName.localeCompare(b.item.facilityName, 'es') ||
            a.item.unitCode.localeCompare(b.item.unitCode, 'es', { numeric: true }) ||
            a.firstDay.localeCompare(b.firstDay),
        )
        .map((l) => ({
          facility: l.item.facilityName,
          unit: l.item.unitCode,
          customer: l.item.customerName,
          contract: l.item.contractNumber,
          plan: l.item.planName,
          from: dayLabel(l.firstDay),
          to: dayLabel(l.lastDay),
          days: l.days,
          movement: l.movements.map((m) => INSURANCE_MOVEMENT_LABELS[m]).join(' · '),
          premium: l.item.monthlyPremium,
          accrued: l.accruedCents / 100,
          vat: l.vatCents / 100,
          accruedVat: (l.accruedCents + l.vatCents) / 100,
        })),
      summary: [
        { label: 'Unidades aseguradas en el mes', value: String(s.insured) },
        { label: 'Aseguradas a final de mes', value: String(s.insuredAtMonthEnd) },
        { label: 'Altas', value: String(s.started) },
        { label: 'Bajas', value: String(s.ended) },
        { label: 'Cambios de plan', value: String(s.changed) },
        { label: 'Días cubiertos', value: String(s.days) },
        { label: 'Prima del mes sin IVA', value: money(s.accruedCents) },
        { label: 'IVA de la prima', value: money(s.vatCents) },
        { label: 'Prima del mes con IVA', value: money(s.accruedCents + s.vatCents) },
        ...report.byPlan.map((p) => ({
          label: `Plan «${p.planName}»`,
          value: `${p.contracts} ${p.contracts === 1 ? 'unidad' : 'unidades'} · ${p.days} días · ${money(p.accruedCents)} sin IVA`,
        })),
        { label: 'Facturado por seguro (base)', value: money(report.billed.baseCents) },
        { label: 'Facturado por seguro (IVA)', value: money(report.billed.vatCents) },
        { label: 'Facturado por seguro (total)', value: money(report.billed.totalCents) },
        {
          label: 'Nota',
          value:
            'Lo facturado son las líneas de seguro de las facturas emitidas en el mes; los abonos por devoluciones no se separan por concepto.',
        },
      ],
    };
  }
}

export const INSURANCE_REPORT_GENERATORS = [InsuredUnitsGenerator, InsuranceMonthGenerator];
