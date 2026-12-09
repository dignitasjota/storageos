import { Injectable } from '@nestjs/common';

import { todayInTimezone, zonedDayStart } from '../../common/format';
import { ALL_FACILITIES } from '../analytics/analytics-scope';
import { AnalyticsTrendsService } from '../analytics/analytics-trends.service';
import {
  collectedWhere,
  contractMoveRows,
  tenantTimezone,
  unitCounts,
} from '../analytics/business-metrics';
import { PrismaService } from '../database/prisma.service';

import type { SuccessStoryComputedValue } from '@storageos/shared';

const DAY = 86_400_000;

/** Origen de las credenciales que el sistema emite solo (al firmar o al pagar). */
const AUTO_ACCESS_SOURCES = ['contract_signed', 'invoice_paid'] as const;

const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : null);

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('es-ES')} ${n === 1 ? one : many}`;

/**
 * Cifras de un caso de éxito con los datos reales de su centro. Solo devuelve
 * agregados (porcentajes y recuentos), nunca nada de un inquilino.
 *
 * Cada cifra usa la definición que ya existe en la aplicación para no contar
 * otra cosa que el negocio ve en su panel: `unitCounts` (Analítica →
 * Ocupación), `getOccupancyHistory` (ocupación mes a mes), `contractMoveRows`
 * (altas de Analítica → Bajas), `collectedWhere` («Cobrado» del Resumen). Las
 * consultas van con el contexto del tenant (RLS): esas definiciones no filtran
 * por tenant porque cuentan con él.
 */
@Injectable()
export class SuccessStoryMetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly trends: AnalyticsTrendsService,
  ) {}

  async compute(tenantId: string, now = new Date()): Promise<SuccessStoryComputedValue[]> {
    const history = await this.trends.getOccupancyHistory(tenantId, 1);
    const rest = await this.prisma.withTenant(async (tx) => {
      const timezone = await tenantTimezone(tx, tenantId);
      const today = todayInTimezone(timezone, now);
      // Los últimos 12 meses: desde el mismo día del año pasado, en la hora del negocio.
      const fromDay = new Date(today.getTime() - 365 * DAY).toISOString().slice(0, 10);
      const from = zonedDayStart(fromDay, timezone);
      // Las columnas de fecha (vencimiento, emisión) van como medianoche UTC.
      const fromDate = new Date(`${fromDay}T00:00:00.000Z`);

      const [counts, facilities, moves] = await Promise.all([
        unitCounts(tx, ALL_FACILITIES),
        // Los mismos locales que cuentan sus trasteros (`unitWhere`).
        tx.facility.count({ where: { deletedAt: null, preOpening: false } }),
        contractMoveRows(tx, ALL_FACILITIES, from, now),
      ]);
      const moveInIds = moves.moveIns.map((m) => m.id);

      const [onlineLeads, moveInContracts, autoIssued, dueInvoices, collected] = await Promise.all([
        // Altas que salieron de una reserva online: el contacto que la hizo
        // guarda la reserva (`bookedAt`) y el contrato (como Marketing).
        moveInIds.length
          ? tx.lead.findMany({
              where: { convertedContractId: { in: moveInIds }, bookedAt: { not: null } },
              select: { convertedContractId: true },
            })
          : Promise.resolve([]),
        moveInIds.length
          ? tx.contract.findMany({
              where: { id: { in: moveInIds } },
              select: { id: true, customerId: true },
            })
          : Promise.resolve([]),
        // Facturas emitidas sin nadie del equipo: su emisión quedó registrada sin usuario.
        tx.auditLog.findMany({
          where: { action: 'invoice.issued', userId: null, occurredAt: { gte: from, lt: now } },
          select: { entityId: true },
        }),
        // Facturas que vencieron en los últimos 12 meses (como «Cobros del mes»).
        tx.invoice.findMany({
          where: {
            deletedAt: null,
            kind: 'invoice',
            status: { notIn: ['draft', 'cancelled', 'rectified'] },
            total: { gt: 0 },
            dueDate: { gte: fromDate, lt: today },
          },
          select: { dueDate: true, paidAt: true, status: true },
        }),
        tx.payment.findMany({
          where: collectedWhere(ALL_FACILITIES, from, now),
          select: { amount: true, refundedAmount: true, gateway: true, methodType: true },
        }),
      ]);

      // Altas con el acceso emitido solo.
      const customerIds = [...new Set(moveInContracts.map((c) => c.customerId))];
      const autoAccess = customerIds.length
        ? await tx.accessCredential.findMany({
            where: {
              customerId: { in: customerIds },
              OR: AUTO_ACCESS_SOURCES.map((source) => ({
                metadata: { path: ['source'], equals: source },
              })),
            },
            select: { customerId: true },
          })
        : [];
      const withAutoAccess = new Set(autoAccess.map((c) => c.customerId));
      const autoAccessMoveIns = moveInContracts.filter((c) =>
        withAutoAccess.has(c.customerId),
      ).length;
      const onlineMoveIns = new Set(onlineLeads.map((l) => l.convertedContractId)).size;

      // Solo las facturas de verdad (ni rectificativas ni justificantes de fianza).
      const issuedIds = [
        ...new Set(autoIssued.map((a) => a.entityId).filter((id): id is string => !!id)),
      ];
      const autoInvoices = issuedIds.length
        ? await tx.invoice.findMany({
            where: {
              id: { in: issuedIds },
              deletedAt: null,
              kind: 'invoice',
              invoiceType: { in: ['F1', 'F2'] },
            },
            select: { issueDate: true },
          })
        : [];
      // La media sale de los meses con facturación (un centro con 3 meses no divide por 12).
      const firstIssue = await tx.invoice.findFirst({
        where: {
          deletedAt: null,
          kind: 'invoice',
          issueDate: { not: null, gte: fromDate },
        },
        orderBy: { issueDate: 'asc' },
        select: { issueDate: true },
      });
      const months = firstIssue?.issueDate
        ? Math.min(
            12,
            Math.max(
              1,
              Math.ceil((today.getTime() - firstIssue.issueDate.getTime()) / (30.44 * DAY)),
            ),
          )
        : 12;

      // Cobrada en plazo: pagada como tarde el día de su vencimiento, en la hora del negocio.
      const onTime = dueInvoices.filter(
        (inv) =>
          inv.paidAt &&
          inv.dueDate &&
          todayInTimezone(timezone, inv.paidAt).getTime() <= inv.dueDate.getTime(),
      ).length;

      // Lo cobrado por pasarela (tarjeta guardada, Stripe, GoCardless, Redsys) o
      // por domiciliación SEPA, frente a todo lo cobrado (neto de devoluciones).
      let totalCents = 0;
      let autoCents = 0;
      for (const p of collected) {
        const net = Math.round(Number(p.amount) * 100) - Math.round(Number(p.refundedAmount) * 100);
        totalCents += net;
        if (p.gateway !== 'manual' || p.methodType === 'sepa_debit') autoCents += net;
      }

      const moveIns = moveInIds.length;
      const values: SuccessStoryComputedValue[] = [
        {
          key: 'occupancy_now',
          value: pct(counts.occupied, counts.total),
          base: counts.total ? plural(counts.total, 'trastero', 'trasteros') : null,
        },
        { key: 'units', value: counts.total || null, base: null },
        { key: 'facilities', value: facilities || null, base: null },
        {
          key: 'online_bookings_pct',
          value: pct(onlineMoveIns, moveIns),
          base: moveIns ? plural(moveIns, 'alta', 'altas') : null,
        },
        {
          key: 'auto_access_pct',
          value: pct(autoAccessMoveIns, moveIns),
          base: moveIns ? plural(moveIns, 'alta', 'altas') : null,
        },
        {
          key: 'auto_invoices_month',
          value: autoInvoices.length ? autoInvoices.length / months : null,
          base: autoInvoices.length
            ? `${plural(autoInvoices.length, 'factura', 'facturas')} en ${plural(months, 'mes', 'meses')}`
            : null,
        },
        {
          key: 'on_time_pct',
          value: pct(onTime, dueInvoices.length),
          base: dueInvoices.length ? plural(dueInvoices.length, 'factura', 'facturas') : null,
        },
        {
          key: 'auto_collection_pct',
          value: totalCents > 0 ? pct(autoCents, totalCents) : null,
          base: null,
        },
      ];
      return values;
    }, tenantId);

    const yearAgo = history.yearAgo;
    return [
      ...rest.slice(0, 1),
      {
        key: 'occupancy_year_ago',
        value: yearAgo?.totalUnits ? yearAgo.occupancy * 100 : null,
        base: yearAgo?.totalUnits ? plural(yearAgo.totalUnits, 'trastero', 'trasteros') : null,
      },
      ...rest.slice(1),
    ];
  }
}
