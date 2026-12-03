import { REDSYS_UNANSWERED_AFTER_MS } from '../platform-due';
import { readableCardError } from '../platform-dunning-message';

import type { RedsysOrderViewStatus } from '@storageos/shared';

/** Lo que hace falta de un pedido del TPV para decir cómo está. */
export interface RedsysOrderOutcomeInput {
  status: string;
  kind: string;
  dsResponse: string | null;
  createdAt: Date;
  paymentId: string | null;
  registerError: string | null;
  amountCents: number;
}

/**
 * Estado de un pedido tal como se enseña: un cobro automático con 48 h sin
 * respuesta es «sin respuesta del banco» y uno cobrado cuyo pago no se pudo
 * registrar, «cobrado sin registrar».
 */
export function redsysOrderViewStatus(
  row: Pick<RedsysOrderOutcomeInput, 'status' | 'createdAt' | 'paymentId'>,
  now: Date,
): RedsysOrderViewStatus {
  if (row.status === 'charging') {
    return now.getTime() - row.createdAt.getTime() >= REDSYS_UNANSWERED_AFTER_MS
      ? 'unanswered'
      : 'charging';
  }
  if (row.status === 'paid') return row.paymentId ? 'paid' : 'unregistered';
  if (row.status === 'pending' || row.status === 'replaced') return row.status;
  return 'failed';
}

const capitalize = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Códigos de Redsys que no son un rechazo de la tarjeta. */
const NON_CARD_CODES: Record<string, string> = {
  '9915': 'El titular canceló el pago en la página del banco',
  '9256': 'El comercio no puede hacer pagos con tarjeta guardada',
  '9257': 'Esta tarjeta no admite pagos con tarjeta guardada',
};

/**
 * El resultado de un pedido en palabras (motivo del rechazo, quién lo
 * resolvió…). Null si no hay nada que decir (un pago sin terminar).
 */
export function redsysOrderOutcome(row: RedsysOrderOutcomeInput, now: Date): string | null {
  const view = redsysOrderViewStatus(row, now);
  const code = (row.dsResponse ?? '').trim();
  switch (view) {
    case 'charging':
      return 'Esperando la respuesta del banco';
    case 'unanswered':
      return 'Más de 48 h sin respuesta del banco: resuélvelo en «Hoy»';
    case 'unregistered':
      if (row.registerError === 'tenant_cancelled') {
        return 'Cobrado a un tenant dado de baja: devuélvele el dinero';
      }
      return row.registerError
        ? `Cobrado, pero el pago no se pudo registrar (${row.registerError.slice(0, 120)})`
        : 'Cobrado, pendiente de registrar el pago';
    case 'paid':
      if (code === 'manual') return 'Marcado como cobrado a mano';
      if (code === 'sin cobro' || row.amountCents === 0) return 'Sin cobro (cupón del 100 %)';
      return row.kind === 'auto' ? 'Cobrado con la tarjeta guardada' : 'Cobrado';
    case 'failed': {
      if (code === 'sin respuesta') return 'El banco no respondió y se marcó como no cobrado';
      if (!code) return 'El banco avisó sin código de respuesta (no se cobró)';
      if (NON_CARD_CODES[code]) return NON_CARD_CODES[code];
      if (/^SIS\d+/i.test(code)) return `Error del TPV (${code.toUpperCase()})`;
      return capitalize(readableCardError(`Redsys ${code}`) ?? 'El banco ha rechazado el cobro');
    }
    case 'replaced':
      return 'Sustituido por otro pedido del mismo tenant';
    case 'pending':
    default:
      return null;
  }
}
