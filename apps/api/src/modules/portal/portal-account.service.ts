import { Injectable } from '@nestjs/common';
import {
  rentTax,
  type PortalAccountDto,
  type PortalAccountLineDto,
  type PortalDunningStepDto,
} from '@storageos/shared';

import { accessCutApplied, accessCutUndecided } from '../../common/access-cut';
import { todayInTimezone } from '../../common/format';
import { gatewayCutPendingSince } from '../../common/gateway-cut';
import { lastBilledPeriodWhere, nextContractCharge } from '../../common/next-charge';
import { resolvePayVia } from '../../common/pay-via';
import { planInstallmentDue } from '../../common/payment-plan-guard';
import { isPendingPreOpening } from '../../common/pre-opening';
import {
  CHARGEABLE_MANDATE_WHERE,
  NO_PAYMENT_IN_FLIGHT,
  PAYABLE_INVOICE_WHERE,
} from '../../common/sepa-remittance-guard';
import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Prisma } from '@storageos/database';

const DAY = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const STEP_TYPES = new Set<PortalDunningStepDto['type']>([
  'email_reminder',
  'email_reminder_final',
  'late_fee',
  'access_block',
  'legal_notice',
]);

/**
 * «Mi cuenta» del inquilino en el portal: lo que paga al mes con IVA, cómo se
 * le cobra, el próximo cargo y, si debe algo, cuánto y qué pasará si no paga.
 * Lo que ya se está cobrando (adeudo en curso o en remesa) va aparte: no es
 * algo que tenga que pagar.
 */
@Injectable()
export class PortalAccountService {
  constructor(private readonly admin: PrismaAdminService) {}

  /** Planes de pago que va cumpliendo: qué facturas cubren y la cuota que toca. */
  private async onTrackPlans(
    tenantId: string,
    customerId: string,
    today: string,
  ): Promise<{ invoiceIds: string[]; installments: { amount: number; dueDate: string }[] }> {
    const active = await this.admin.paymentPlan.findMany({
      where: { tenantId, customerId, status: 'active' },
      select: { invoiceIds: true },
    });
    const invoiceIds: string[] = [];
    const installments: { amount: number; dueDate: string }[] = [];
    for (const plan of active) {
      const first = plan.invoiceIds[0];
      if (!first) continue;
      const due = await planInstallmentDue(this.admin, first, today);
      if (due?.late) continue;
      invoiceIds.push(...plan.invoiceIds);
      if (due) installments.push({ amount: due.cents / 100, dueDate: due.dueDate });
    }
    return { invoiceIds, installments };
  }

  async account(
    tenantId: string,
    customerId: string,
    canSetupAutomatic: boolean,
    now = new Date(),
  ): Promise<PortalAccountDto> {
    const open: Prisma.InvoiceWhereInput = {
      tenantId,
      customerId,
      deletedAt: null,
      // También el primer pago de una reserva (su factura se emite al pagarlo).
      ...PAYABLE_INVOICE_WHERE,
    };
    const [tenant, contracts, methods, mandate, settled, inFlight] = await Promise.all([
      this.admin.tenant.findUnique({
        where: { id: tenantId },
        select: { autoChargeOnIssue: true },
      }),
      this.admin.contract.findMany({
        where: { tenantId, customerId, deletedAt: null, status: { in: ['active', 'ending'] } },
        select: {
          id: true,
          status: true,
          priceMonthly: true,
          discountAmount: true,
          insurancePrice: true,
          billingIntervalMonths: true,
          startDate: true,
          endDate: true,
          billingStartsOn: true,
          freeMonthsRemaining: true,
          insuranceEndsOn: true,
          prepayDiscountPct: true,
          preOpening: true,
          preOpeningStartedAt: true,
          insurancePlan: { select: { name: true, taxRate: true } },
          unit: {
            select: {
              code: true,
              facility: { select: { name: true } },
              unitType: { select: { propertyKind: true } },
            },
          },
          invoices: {
            // Lo ya facturado (también un borrador): la recurrente no lo repite.
            where: lastBilledPeriodWhere,
            select: { periodEnd: true },
            orderBy: { periodEnd: 'desc' },
            take: 1,
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.admin.paymentMethod.findMany({
        where: { tenantId, customerId, deletedAt: null, type: { in: ['card', 'sepa_debit'] } },
        select: { type: true, isDefault: true, last4: true, brand: true },
      }),
      this.admin.sepaMandate.findFirst({
        where: { tenantId, customerId, ...CHARGEABLE_MANDATE_WHERE },
        select: { ibanLast4: true, reference: true },
        orderBy: { createdAt: 'desc' },
      }),
      // Facturas abiertas sin un cobro en marcha: lo que de verdad tiene que pagar.
      this.admin.forTenant(tenantId).invoice.findMany({
        where: { ...open, ...NO_PAYMENT_IN_FLIGHT },
        select: { id: true, status: true, dueDate: true, total: true, amountPaid: true },
        orderBy: { dueDate: 'asc' },
      }),
      this.admin.forTenant(tenantId).invoice.findMany({
        where: { ...open, NOT: NO_PAYMENT_IN_FLIGHT },
        select: { total: true, amountPaid: true },
      }),
    ]);

    const lines: PortalAccountLineDto[] = contracts.map((c) => {
      const vat = rentTax(c.unit.unitType?.propertyKind).taxRate;
      const rent = round2(
        Math.max(0, Number(c.priceMonthly) - Number(c.discountAmount)) * (1 + vat / 100),
      );
      const insurance = round2(
        Number(c.insurancePrice ?? 0) * (1 + Number(c.insurancePlan?.taxRate ?? 21) / 100),
      );
      return {
        contractId: c.id,
        unitCode: c.unit.code,
        facilityName: c.unit.facility.name,
        rent,
        insurance,
        insuranceName: c.insurancePlan?.name ?? null,
        total: round2(rent + insurance),
        billingIntervalMonths: c.billingIntervalMonths,
        ending: c.status === 'ending',
      };
    });

    // Próximo cargo: el primer periodo sin facturar, con la regla de la
    // facturación recurrente (el mes en curso si aún no tiene factura y ya le
    // toca). Una reserva antes de la apertura aún no tiene cargos.
    const today = todayInTimezone('Europe/Madrid', now);
    const charges = contracts
      .map((c, i) => ({ c, line: lines[i]! }))
      .filter(({ c }) => !isPendingPreOpening(c))
      .map(({ c, line }) =>
        nextContractCharge(
          { ...c, coveredUntil: c.invoices[0]?.periodEnd ?? null },
          { rent: line.rent, insurance: line.insurance },
          today,
        ),
      )
      .filter((x): x is NonNullable<typeof x> => !!x)
      .sort((a, b) => a.date.getTime() - b.date.getTime());
    let nextCharge: PortalAccountDto['nextCharge'] = null;
    if (charges.length) {
      const first = charges[0]!.date.getTime();
      nextCharge = {
        date: charges[0]!.date.toISOString().slice(0, 10),
        amount: round2(
          charges.filter((x) => x.date.getTime() === first).reduce((s, x) => s + x.amount, 0),
        ),
      };
    }

    const pend = (i: { total: unknown; amountPaid: unknown }) =>
      Math.max(0, Number(i.total) - Number(i.amountPaid));
    // Lo que está en un plan de pagos al día no se le reclama entero ni se le
    // amenaza con el corte: el escalado está parado mientras cumpla.
    const plans = await this.onTrackPlans(tenantId, customerId, today.toISOString().slice(0, 10));
    const overdueRows = settled.filter(
      (i) => i.status === 'overdue' && !plans.invoiceIds.includes(i.id),
    );
    let overdue: PortalAccountDto['overdue'] = null;
    if (overdueRows.length) {
      const oldest = overdueRows[0]!;
      const actions = await this.admin.dunningAction.findMany({
        where: {
          tenantId,
          invoiceId: { in: overdueRows.map((i) => i.id) },
          supersededAt: null,
        },
        select: {
          invoiceId: true,
          actionType: true,
          scheduledFor: true,
          executedAt: true,
          status: true,
          result: true,
        },
        orderBy: { scheduledFor: 'asc' },
      });
      const since = oldest.dueDate ?? now;
      const cutApplied = actions.some(accessCutApplied);
      const cutPending = cutApplied
        ? (await gatewayCutPendingSince(this.admin, [customerId])).has(customerId)
        : false;
      overdue = {
        amount: round2(overdueRows.reduce((s, i) => s + pend(i), 0)),
        since: since.toISOString().slice(0, 10),
        days: Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY)),
        steps: actions
          .filter(
            (a) =>
              a.invoiceId === oldest.id &&
              STEP_TYPES.has(a.actionType as PortalDunningStepDto['type']) &&
              a.status !== 'cancelled' &&
              // Un corte que no llegó a aplicarse no se cuenta como hecho.
              !accessCutUndecided(a),
          )
          .map((a) => ({
            type: a.actionType as PortalDunningStepDto['type'],
            date: (a.executedAt ?? a.scheduledFor).toISOString(),
            done: !!a.executedAt,
          })),
        // Cortado de verdad solo cuando ya no abre ninguna puerta: mientras la orden de
        // quitar el código no llega a la controladora, el código sigue abriendo.
        accessBlocked: cutApplied && !cutPending,
        accessCutPending: cutApplied && cutPending,
      };
    }

    // Misma regla que el panel y los correos: tarjeta o adeudo con el cobro
    // automático del negocio; si no, el mandato SEPA (remesa); si no, lo guardado.
    const pay = resolvePayVia({
      autoChargeOnIssue: !!tenant?.autoChargeOnIssue,
      methods,
      mandate,
    });
    return {
      monthly: round2(lines.reduce((s, l) => s + l.total, 0)),
      lines,
      payVia: pay.via,
      payBrand: pay.method?.type === 'card' ? (pay.method.brand ?? null) : null,
      payLast4: pay.last4,
      sepaMandate: mandate ? { reference: mandate.reference, ibanLast4: mandate.ibanLast4 } : null,
      automatic: pay.automatic,
      canSetupAutomatic,
      nextCharge,
      inProgress: round2(inFlight.reduce((s, i) => s + pend(i), 0)),
      overdue,
      pendingNotDue: round2(
        settled
          .filter((i) => i.status === 'issued' && !plans.invoiceIds.includes(i.id))
          .reduce((s, i) => s + pend(i), 0),
      ),
      plan: plans.invoiceIds.length > 0 ? plans : null,
    };
  }
}
