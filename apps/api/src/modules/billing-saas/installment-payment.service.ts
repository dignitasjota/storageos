import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { addonPaymentDescription, allocateCents } from '@storageos/shared';

import { PrismaAdminService } from '../database/prisma-admin.service';

import { BillingSaasService } from './billing-saas.service';
import { addMonthsUtc, chargeForPeriods } from './platform-due';
import { assertStripeSubscriptionWritableInRecovery } from './stripe-subscription-guard';
import {
  computeDues,
  DUE_SUBSCRIPTION_INCLUDE,
  subscriptionDueOf,
} from './subscription-due.loader';

import type {
  AdminInstallmentPaymentResultDto,
  RecordInstallmentPaymentInput,
  TenantSubscriptionPaymentDto,
} from '@storageos/shared';

const round2 = (n: number) => Math.round(n * 100) / 100;
/** La misma ventana que la protección contra el doble clic del pago a mano. */
const DEDUPE_MS = 60_000;

interface PlannedAddon {
  tenantAddonId: string;
  name: string;
  months: number;
  expectedDue: Date;
  start: Date;
  end: Date;
  expectedCents: number;
}

/**
 * «Registrar pago» marcando qué cuotas se pagan (Cobros pendientes y la ficha
 * del tenant). Salda exactamente lo marcado, de la más antigua a la más
 * reciente, con la deuda única (`computeSubscriptionDue`):
 *  - las N primeras cuotas de la suscripción: un pago que alarga el periodo
 *    N cuotas (con el cupón vigente, como la remesa y el TPV);
 *  - los N primeros meses de cada extra cobrado aparte: un pago por extra que
 *    adelanta su fecha de cobro N meses.
 * Lo cobrado se reparte entre esos pagos en proporción a lo que vale cada uno.
 *
 * La protección contra el doble clic es la del pago a mano (mismo origen,
 * importe y concepto en 60 s devuelve lo ya registrado): aquí se mira el
 * conjunto de pagos del registro.
 */
@Injectable()
export class InstallmentPaymentService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly billing: BillingSaasService,
  ) {}

  async record(
    tenantId: string,
    input: RecordInstallmentPaymentInput,
    now = new Date(),
  ): Promise<AdminInstallmentPaymentResultDto> {
    await assertStripeSubscriptionWritableInRecovery(
      this.admin,
      tenantId,
      'registrar un pago de una suscripción de Stripe',
    );
    const paidAt = input.paidAt ? new Date(input.paidAt) : null;
    if (paidAt && paidAt.getTime() > now.getTime() + 5 * 60_000) {
      throw new BadRequestException({
        code: 'paid_at_in_future',
        message: 'La fecha del pago no puede ser posterior a hoy.',
      });
    }

    const row = await this.admin.tenantSubscription.findUnique({
      where: { tenantId },
      include: DUE_SUBSCRIPTION_INCLUDE,
    });
    if (!row) {
      throw new NotFoundException({
        code: 'subscription_not_found',
        message: 'El tenant no tiene una suscripción.',
      });
    }
    if (row.tenant.deletedAt || row.tenant.status === 'cancelled' || row.status === 'cancelled') {
      throw new BadRequestException({
        code: 'tenant_not_live',
        message: 'Está dado de baja o anonimizado: no se le cobran cuotas.',
      });
    }
    if (row.tenant.billingExempt) {
      throw new BadRequestException({
        code: 'tenant_exempt',
        message: 'Es una cuenta exenta de pago.',
      });
    }

    const addonNames = new Map(row.tenant.subscriptionAddons.map((a) => [a.id, a.addon.name]));
    const duplicate = await this.recentDuplicate(tenantId, input, addonNames, now);
    if (duplicate) return duplicate;

    const { dues } = await computeDues(this.admin, [row], now);
    const due = dues.get(tenantId)!;

    // ---- la cuota
    let planCents = 0;
    let planCoupon: { couponId: string; discount: number; periods: number } | null = null;
    if (input.planInstallments > 0) {
      const o = due.overdue;
      if (!o || input.planInstallments > o.periods) {
        throw new BadRequestException({
          code: 'installments_not_owed',
          message: o
            ? `Solo debe ${o.periods} ${o.periods === 1 ? 'cuota' : 'cuotas'} de la suscripción.`
            : 'No debe ninguna cuota de la suscripción.',
        });
      }
      if (o.installments.slice(0, input.planInstallments).some((i) => i.inBank)) {
        throw new ConflictException({
          code: 'installment_in_bank',
          message:
            'El adeudo SEPA de esa cuota está en el banco: confirma o marca como devuelta la remesa antes de registrar otro pago.',
        });
      }
      if (row.billingMode === 'stripe' && !input.settleStripe) {
        throw new BadRequestException({
          code: 'stripe_settle_required',
          message:
            'La cuota la cobra Stripe: marca «Saldar la cuota fallida de Stripe» para pasarla a pago a mano y darla por pagada.',
        });
      }
      const charge = chargeForPeriods(due, input.planInstallments);
      planCents = Math.round(charge.total * 100);
      if (due.coupon && charge.discount > 0) {
        planCoupon = {
          couponId: due.coupon.couponId,
          discount: charge.discount,
          periods: charge.couponPeriods,
        };
      }
    }

    // ---- los extras
    const planned: PlannedAddon[] = [];
    for (const sel of input.addons) {
      const a = due.addons.find((x) => x.id === sel.tenantAddonId);
      if (!a || !a.overdue) {
        throw new BadRequestException({
          code: 'addon_not_owed',
          message: `${addonNames.get(sel.tenantAddonId) ?? 'Ese extra'} no tiene meses pendientes.`,
        });
      }
      if (sel.months > a.overdue.periods) {
        throw new BadRequestException({
          code: 'addon_months_not_owed',
          message: `De ${a.name} solo debe ${a.overdue.periods} ${a.overdue.periods === 1 ? 'mes' : 'meses'}.`,
        });
      }
      const expectedDue = new Date(sel.expectedDue);
      if (!a.nextChargeAt || a.nextChargeAt.getTime() !== expectedDue.getTime()) {
        throw new ConflictException({
          code: 'addon_already_charged',
          message: `${a.name} ya se ha cobrado entretanto: actualiza la página.`,
        });
      }
      planned.push({
        tenantAddonId: a.id,
        name: a.name,
        months: sel.months,
        expectedDue,
        start: a.overdue.since,
        end: addMonthsUtc(a.overdue.since, sel.months),
        expectedCents: Math.round(a.monthly * 100) * sel.months,
      });
    }

    const expectedCents = planCents + planned.reduce((s, p) => s + p.expectedCents, 0);
    const amountCents = Math.round(input.amount * 100);
    const weights = [
      ...(input.planInstallments > 0 ? [planCents] : []),
      ...planned.map((p) => p.expectedCents),
    ];
    const shares = allocateCents(amountCents, weights);
    const planShare = input.planInstallments > 0 ? shares.shift()! : 0;

    // Reserva los extras por su fecha (de dos clics o dos personas, pasa uno).
    const claimed: PlannedAddon[] = [];
    const release = async (list: PlannedAddon[]) => {
      for (const p of list) {
        await this.admin.tenantSubscriptionAddon.updateMany({
          where: { id: p.tenantAddonId, nextChargeAt: p.end },
          data: { nextChargeAt: p.expectedDue },
        });
      }
    };
    for (const p of planned) {
      const res = await this.admin.tenantSubscriptionAddon.updateMany({
        where: { id: p.tenantAddonId, nextChargeAt: p.expectedDue, suspendedAt: null },
        data: { nextChargeAt: p.end },
      });
      if (res.count !== 1) {
        await release(claimed);
        throw new ConflictException({
          code: 'addon_already_charged',
          message: `${p.name} ya se ha cobrado entretanto: actualiza la página.`,
        });
      }
      claimed.push(p);
    }

    const payments: TenantSubscriptionPaymentDto[] = [];
    if (input.planInstallments > 0) {
      let planPayment: TenantSubscriptionPaymentDto;
      try {
        planPayment = await this.billing.recordManualPayment({
          tenantId,
          provider: input.provider,
          amount: round2(planShare / 100),
          // Si se cobra menos de lo que valen las cuotas, la diferencia queda
          // anotada como descuento (con cupón, el del cupón).
          discount: planCoupon
            ? null
            : planShare < planCents
              ? round2((planCents - planShare) / 100)
              : null,
          appliedCoupon: planCoupon,
          currency: input.currency,
          durationMonths: input.planInstallments * due.periodMonths,
          extendsPeriod: true,
          billingCycle: due.cycle,
          ...(paidAt ? { paidAt } : {}),
          description: input.note || null,
          ...(row.billingMode === 'stripe' && input.settleStripe ? { switchToManual: true } : {}),
        });
      } catch (err) {
        await release(claimed);
        throw err;
      }
      if (planPayment.deduplicated) {
        await release(claimed);
        return {
          payments: [planPayment],
          expected: round2(expectedCents / 100),
          amount: input.amount,
          deduplicated: true,
          stillOwed: (await subscriptionDueOf(this.admin, tenantId))?.pendingTotal ?? 0,
        };
      }
      payments.push(planPayment);
    }

    for (let i = 0; i < planned.length; i++) {
      const p = planned[i]!;
      const share = shares[i] ?? 0;
      try {
        payments.push(
          await this.billing.recordManualPayment({
            tenantId,
            provider: input.provider,
            amount: round2(share / 100),
            discount: share < p.expectedCents ? round2((p.expectedCents - share) / 100) : null,
            currency: input.currency,
            durationMonths: p.months,
            extendsPeriod: false,
            ...(paidAt ? { paidAt } : {}),
            description: addonPaymentDescription(p.name),
            period: { start: p.start, end: p.end },
            // El cobro ya está reservado por su fecha.
            dedupe: false,
          }),
        );
      } catch (err) {
        await release(planned.slice(i));
        throw err;
      }
    }

    const after = await subscriptionDueOf(this.admin, tenantId);
    return {
      payments,
      expected: round2(expectedCents / 100),
      amount: input.amount,
      deduplicated: false,
      stillOwed: after?.pendingTotal ?? 0,
    };
  }

  /**
   * Doble clic: el mismo registro (mismo origen e importe total, con los mismos
   * conceptos) en los últimos 60 s devuelve los pagos ya registrados.
   */
  private async recentDuplicate(
    tenantId: string,
    input: RecordInstallmentPaymentInput,
    addonNames: Map<string, string>,
    now: Date,
  ): Promise<AdminInstallmentPaymentResultDto | null> {
    const recent = await this.admin.tenantSubscriptionPayment.findMany({
      where: {
        tenantId,
        provider: input.provider,
        status: 'paid',
        voidedAt: null,
        createdAt: { gte: new Date(now.getTime() - DEDUPE_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, amount: true, description: true },
    });
    if (recent.length === 0) return null;
    const wanted = [
      ...(input.planInstallments > 0 ? [input.note || null] : []),
      ...input.addons.map((a) => addonPaymentDescription(addonNames.get(a.tenantAddonId) ?? '')),
    ];
    const picked: typeof recent = [];
    for (const d of wanted) {
      const hit = recent.find((r) => r.description === d && !picked.includes(r));
      if (!hit) return null;
      picked.push(hit);
    }
    const sum = picked.reduce((s, r) => s + Math.round(Number(r.amount) * 100), 0);
    if (sum !== Math.round(input.amount * 100)) return null;
    const ids = new Set(picked.map((p) => p.id));
    const all = await this.billing.listSaasPayments(tenantId);
    return {
      payments: all.filter((p) => ids.has(p.id)),
      expected: input.amount,
      amount: input.amount,
      deduplicated: true,
      stillOwed: (await subscriptionDueOf(this.admin, tenantId, now))?.pendingTotal ?? 0,
    };
  }
}
