import { ConflictException } from '@nestjs/common';

import { formatEur } from '../../common/format';
import { subtractAmounts, toCents } from '../../common/money';

import type { RefundInvoiceInput } from '@storageos/shared';

export interface UnconfirmedRefund {
  amount: number;
  since: Date;
}

/**
 * Devolución que se pidió a la pasarela y de la que no se sabe si se hizo. Deja
 * de contar sola cuando lo devuelto del cobro la alcanza (el aviso de la
 * pasarela también la aclara).
 */
export function unconfirmedRefund(
  payment: {
    refundedAmount: unknown;
    refundUnconfirmedTotal?: unknown;
    refundUnconfirmedAt?: Date | null;
  } | null,
): UnconfirmedRefund | null {
  if (!payment?.refundUnconfirmedTotal || !payment.refundUnconfirmedAt) return null;
  const total = Number(payment.refundUnconfirmedTotal);
  const refunded = Number(payment.refundedAmount);
  if (toCents(total) <= toCents(refunded)) return null;
  return { amount: subtractAmounts(total, refunded), since: payment.refundUnconfirmedAt };
}

/**
 * Con una devolución sin confirmar solo se puede repetir esa misma (se busca en
 * la pasarela antes de pedirla otra vez). Dejar el importe como saldo a favor es
 * otra vía: hay que confirmar que se ha leído el aviso.
 */
export function assertRefundRepeats(pending: UnconfirmedRefund, input: RefundInvoiceInput): void {
  if (input.method === 'credit') {
    if (input.ignoreUnconfirmed) return;
  } else if (toCents(input.amount) === toCents(pending.amount)) {
    return;
  }
  throw new ConflictException({
    code: 'refund_unconfirmed_pending',
    message: `Hay una devolución de ${formatEur(pending.amount)} que puede haberse hecho ya: la pasarela no contestó. Repítela por ese importe para comprobarla antes de devolver de otra forma.`,
    details: { amount: pending.amount, since: pending.since.toISOString() },
  });
}
