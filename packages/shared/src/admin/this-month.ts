import {
  ADMIN_CALENDAR_STATE_GROUP,
  type AdminCalendarChargeState,
  type AdminChargeMethod,
} from './billing-ops';

/**
 * «Este mes» del panel admin (`GET /admin/finance/this-month`): lo que toca
 * cobrar a los tenants en el mes natural en curso (hora de España), lo cobrado,
 * lo que está en curso y lo pendiente, con lo vencido de meses anteriores
 * aparte. No es una fórmula nueva: los cargos salen del calendario de cobros
 * (la proyección con la deuda única de `computeSubscriptionDue`) y lo cobrado,
 * del registro de pagos, como la caja del mes de Finanzas.
 *
 *   esperado = cobrado + en curso (remesa SEPA y tarjeta) + pendiente
 *   pendiente = lo previsto que queda + lo que venció este mes sin cobrar
 *   vencido  = lo que se debe de meses anteriores (aparte)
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
  expected: number;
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
  /** cobrado + en curso + pendiente. */
  expected: number;
  /** Cobrado neto este mes (suscripción y extras, menos lo devuelto de esos cobros). */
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
  /** collected / expected, en % (null sin nada esperado). */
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

/** Un pago cobrado este mes. */
export interface ThisMonthPaymentInput {
  method: AdminChargeMethod;
  /** Neto (cobrado − devuelto). */
  amount: number;
}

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
  const by = new Map<AdminChargeMethod, AdminThisMonthMethodDto>(
    ADMIN_CHARGE_METHODS.map((m) => [
      m,
      { method: m, expected: 0, collected: 0, inProgress: 0, pending: 0 },
    ]),
  );
  let collected = 0;
  let inRemittance = 0;
  let charging = 0;
  let pending = 0;
  let pendingOverdue = 0;
  let overdue = 0;
  const pendingTenants = new Set<string>();
  const remittanceTenants = new Set<string>();
  const overdueTenants = new Set<string>();

  for (const p of payments) {
    const amount = convert(p.amount);
    collected += amount;
    by.get(p.method)!.collected += amount;
  }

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

  const byMethod = [...by.values()].map((r) => ({
    method: r.method,
    collected: round2(r.collected),
    inProgress: round2(r.inProgress),
    pending: round2(r.pending),
    expected: round2(r.collected + r.inProgress + r.pending),
  }));
  const expected = round2(collected + inRemittance + charging + pending);
  return {
    expected,
    collected: round2(collected),
    collectedCount: payments.length,
    inRemittance: round2(inRemittance),
    inRemittanceTenants: remittanceTenants.size,
    charging: round2(charging),
    pending: round2(pending),
    pendingTenants: pendingTenants.size,
    pendingOverdue: round2(pendingOverdue),
    overdue: round2(overdue),
    overdueTenants: overdueTenants.size,
    collectedPct: expected > 0 ? round2((collected / expected) * 100) : null,
    byMethod,
  };
}
