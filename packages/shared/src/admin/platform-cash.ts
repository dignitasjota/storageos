import type { AdminChargeMethod } from './billing-ops';

/**
 * «Cobrado» de la plataforma: lo que los tenants pagan por la suscripción y los
 * extras. Es la única definición del panel super admin (Calendario de cobros,
 * «Hoy», Finanzas, Métricas, «Este mes», objetivos e informe mensual):
 *
 *   cobrado (bruto) = cobros del periodo, por la fecha de cobro
 *   devuelto        = devoluciones del periodo, por la fecha de la devolución
 *                     (reembolsos, contracargos perdidos y adeudos SEPA
 *                     devueltos, que se marcan devueltos ese día)
 *   cobrado neto    = cobrado − devuelto
 *
 * Sin las cuentas exentas (tampoco el negocio propio) ni los pagos anulados.
 * Un pago de noviembre devuelto en diciembre cuenta entero en noviembre y resta
 * en diciembre: así cuadra con el banco y ninguna devolución queda escondida.
 * Un adeudo rechazado al presentar la remesa no es una devolución (no llegó a
 * cobrarse). El API carga los movimientos con `loadPlatformCash`.
 */

/** Un movimiento de caja: un cobro o una devolución, con IVA y en positivo. */
export interface PlatformCashMovement {
  kind: 'paid' | 'refunded';
  method: AdminChargeMethod;
  /** Importe con IVA (los cobros lo llevan siempre). */
  amount: number;
  tenantId: string;
  /** Fecha del cobro o de la devolución. */
  at: Date;
}

/** Cobrado, devuelto y neto de un periodo. */
export interface PlatformCashTotalsDto {
  /** Cobrado en el periodo (por la fecha de cobro), aunque luego se devolviera. */
  gross: number;
  /** Devuelto en el periodo (por la fecha de la devolución). */
  refunded: number;
  /** gross − refunded. */
  net: number;
  /** Cobros del periodo. */
  paidCount: number;
  /** Devoluciones del periodo. */
  refundedCount: number;
}

export interface PlatformCashSummaryDto extends PlatformCashTotalsDto {
  byMethod: Record<AdminChargeMethod, PlatformCashTotalsDto>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const emptyTotals = () => ({ gross: 0, refunded: 0, paidCount: 0, refundedCount: 0 });

function finish(t: ReturnType<typeof emptyTotals>): PlatformCashTotalsDto {
  return {
    gross: round2(t.gross),
    refunded: round2(t.refunded),
    net: round2(t.gross - t.refunded),
    paidCount: t.paidCount,
    refundedCount: t.refundedCount,
  };
}

/**
 * Suma los movimientos en cobrado, devuelto y neto (también por forma de
 * cobro: la devolución resta de la forma con la que se cobró). `convert` pasa
 * cada importe (para quitar el IVA).
 */
export function summarizePlatformCash(
  movements: readonly Pick<PlatformCashMovement, 'kind' | 'method' | 'amount'>[],
  convert: (n: number) => number = (n) => n,
): PlatformCashSummaryDto {
  const total = emptyTotals();
  const by = {
    stripe: emptyTotals(),
    sepa: emptyTotals(),
    redsys: emptyTotals(),
    manual: emptyTotals(),
  } satisfies Record<AdminChargeMethod, ReturnType<typeof emptyTotals>>;
  for (const m of movements) {
    const amount = convert(m.amount);
    const row = by[m.method];
    if (m.kind === 'paid') {
      total.gross += amount;
      total.paidCount += 1;
      row.gross += amount;
      row.paidCount += 1;
    } else {
      total.refunded += amount;
      total.refundedCount += 1;
      row.refunded += amount;
      row.refundedCount += 1;
    }
  }
  return {
    ...finish(total),
    byMethod: {
      stripe: finish(by.stripe),
      sepa: finish(by.sepa),
      redsys: finish(by.redsys),
      manual: finish(by.manual),
    },
  };
}
