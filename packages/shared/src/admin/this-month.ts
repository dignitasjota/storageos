import {
  ADMIN_CALENDAR_STATE_GROUP,
  type AdminCalendarChargeState,
  type AdminChargeMethod,
} from './billing-ops';
import { summarizePlatformCash, type PlatformCashMovement } from './platform-cash';

/**
 * «Este mes» del panel admin (`GET /admin/finance/this-month`): lo que toca
 * cobrar a los tenants en el mes natural en curso (hora de España), lo cobrado,
 * lo que está en curso y lo pendiente, con lo vencido de meses anteriores
 * aparte. No es una fórmula nueva: los cargos salen del calendario de cobros
 * (la proyección con la deuda única de `computeSubscriptionDue`) y lo cobrado,
 * de la definición única de cobrado de la plataforma (`platform-cash.ts`), la
 * misma del calendario, «Hoy», Finanzas y Métricas.
 *
 *   esperado     = cobrado bruto + en curso (remesa SEPA y tarjeta) + pendiente
 *   pendiente    = lo previsto que queda + lo que venció este mes sin cobrar
 *   vencido      = lo que se debe de meses anteriores (aparte)
 *   cobrado neto = cobrado bruto − devuelto este mes
 *
 * Lo devuelto va aparte y no entra en lo esperado: una devolución de este mes
 * puede ser de un cobro de otro mes, y si el periodo vuelve a deberse, la cuota
 * aparece otra vez como pendiente o vencida.
 */

export const ADMIN_CHARGE_METHODS: readonly AdminChargeMethod[] = [
  'stripe',
  'sepa',
  'redsys',
  'manual',
] as const;

export const ADMIN_CHARGE_METHOD_LABELS: Record<AdminChargeMethod, string> = {
  stripe: 'Stripe',
  sepa: 'Remesa SEPA',
  redsys: 'Tarjeta (Redsys)',
  manual: 'A mano',
};

/** Una forma de cobro en «Este mes». */
export interface AdminThisMonthMethodDto {
  method: AdminChargeMethod;
  /** collectedGross + inProgress + pending. */
  expected: number;
  /** Cobrado este mes por la fecha de cobro. */
  collectedGross: number;
  /** Devuelto este mes de cobros de esta forma de cobro. */
  refunded: number;
  /** collectedGross − refunded. */
  collected: number;
  /** En una remesa SEPA sin confirmar o cobrándose con la tarjeta guardada. */
  inProgress: number;
  pending: number;
}

export interface AdminThisMonthDto {
  /** «diciembre de 2026». */
  label: string;
  /** «2026-12». */
  month: string;
  /** Importes con IVA (`true`) o sin él. */
  vatIncluded: boolean;
  /** Los precios de la plataforma ya llevan el IVA. */
  pricesIncludeVat: boolean;
  /** cobrado bruto + en curso + pendiente. */
  expected: number;
  /** Cobrado este mes (suscripción y extras), por la fecha de cobro. */
  collectedGross: number;
  /** Devuelto este mes (por la fecha de la devolución), aparte de lo esperado. */
  refunded: number;
  /** Devoluciones de este mes. */
  refundedCount: number;
  /** Cobrado neto: collectedGross − refunded. */
  collected: number;
  /** Pagos cobrados este mes. */
  collectedCount: number;
  /** Adeudos en una remesa SEPA sin confirmar. */
  inRemittance: number;
  inRemittanceTenants: number;
  /** Cobros con la tarjeta guardada esperando al banco. */
  charging: number;
  /** Lo esperado este mes sin cobrar ni en curso. */
  pending: number;
  pendingTenants: number;
  /** De lo pendiente, lo que ya venció este mes sin cobrarse. */
  pendingOverdue: number;
  /** Lo que se debe de meses anteriores (aparte de lo esperado). */
  overdue: number;
  overdueTenants: number;
  /** collectedGross / expected, en % (null sin nada esperado). */
  collectedPct: number | null;
  byMethod: AdminThisMonthMethodDto[];
}

/** Un cargo del calendario (con la fecha como `Date`). */
export interface ThisMonthChargeInput {
  state: AdminCalendarChargeState;
  method: AdminChargeMethod;
  tenantId: string;
  amount: number;
  /**
   * Vencidos: cada cuota o mes con el día en que vencía (si no viene, el
   * importe entero se toma como vencido el día `date`).
   */
  parts?: { date: Date; amount: number }[];
  date: Date;
}

/** Un cobro o una devolución de este mes (de `loadPlatformCash`). */
export type ThisMonthPaymentInput = Pick<PlatformCashMovement, 'kind' | 'method' | 'amount'>;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Reparte los cargos del calendario y los pagos del mes en las cifras de «Este
 * mes». `monthStart` es el primer instante del mes en hora de España; un cargo
 * vencido antes es de meses anteriores. `convert` pasa cada importe (para
 * quitar el IVA).
 */
export function summarizeThisMonth(
  charges: ThisMonthChargeInput[],
  payments: ThisMonthPaymentInput[],
  monthStart: Date,
  convert: (n: number) => number = (n) => n,
): Omit<AdminThisMonthDto, 'label' | 'month' | 'vatIncluded' | 'pricesIncludeVat'> {
  const by = new Map<AdminChargeMethod, { inProgress: number; pending: number }>(
    ADMIN_CHARGE_METHODS.map((m) => [m, { inProgress: 0, pending: 0 }]),
  );
  let inRemittance = 0;
  let charging = 0;
  let pending = 0;
  let pendingOverdue = 0;
  let overdue = 0;
  const pendingTenants = new Set<string>();
  const remittanceTenants = new Set<string>();
  const overdueTenants = new Set<string>();

  const cash = summarizePlatformCash(payments, convert);

  for (const c of charges) {
    const group = ADMIN_CALENDAR_STATE_GROUP[c.state];
    const row = by.get(c.method)!;
    if (group === 'expected') {
      const amount = convert(c.amount);
      pending += amount;
      row.pending += amount;
      if (amount > 0) pendingTenants.add(c.tenantId);
    } else if (group === 'collecting') {
      const amount = convert(c.amount);
      if (c.state === 'in_remittance') {
        inRemittance += amount;
        remittanceTenants.add(c.tenantId);
      } else {
        charging += amount;
      }
      row.inProgress += amount;
    } else if (group === 'overdue') {
      const parts = c.parts?.length ? c.parts : [{ date: c.date, amount: c.amount }];
      for (const part of parts) {
        const amount = convert(part.amount);
        if (part.date >= monthStart) {
          pending += amount;
          pendingOverdue += amount;
          row.pending += amount;
          if (amount > 0) pendingTenants.add(c.tenantId);
        } else {
          overdue += amount;
          if (amount > 0) overdueTenants.add(c.tenantId);
        }
      }
    }
  }

  const byMethod = ADMIN_CHARGE_METHODS.map((method) => {
    const r = by.get(method)!;
    const c = cash.byMethod[method];
    return {
      method,
      collectedGross: c.gross,
      refunded: c.refunded,
      collected: c.net,
      inProgress: round2(r.inProgress),
      pending: round2(r.pending),
      expected: round2(c.gross + r.inProgress + r.pending),
    };
  });
  const expected = round2(cash.gross + inRemittance + charging + pending);
  return {
    expected,
    collectedGross: cash.gross,
    refunded: cash.refunded,
    refundedCount: cash.refundedCount,
    collected: cash.net,
    collectedCount: cash.paidCount,
    inRemittance: round2(inRemittance),
    inRemittanceTenants: remittanceTenants.size,
    charging: round2(charging),
    pending: round2(pending),
    pendingTenants: pendingTenants.size,
    pendingOverdue: round2(pendingOverdue),
    overdue: round2(overdue),
    overdueTenants: overdueTenants.size,
    collectedPct: expected > 0 ? round2((cash.gross / expected) * 100) : null,
    byMethod,
  };
}
