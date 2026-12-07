import { z } from 'zod';

/**
 * Fianza de un trastero cedido: solo informativa. El propietario deja constancia
 * de cuánto le dieron, cuándo y, al terminar, cuánto devolvió. No genera
 * cobros, facturas ni movimientos de caja.
 */

/** Importe máximo de una fianza (evita un cero de más). */
export const UNIT_CESSION_DEPOSIT_MAX = 100_000;

/** En qué punto está la fianza de una cesión. */
export type UnitCessionDepositStatus =
  | 'none'
  | 'pending'
  | 'received'
  | 'returned'
  | 'partially_returned';

export const UNIT_CESSION_DEPOSIT_STATUS_LABELS: Record<UnitCessionDepositStatus, string> = {
  none: 'Sin fianza',
  pending: 'Pendiente de recibir',
  received: 'Recibida',
  returned: 'Devuelta',
  partially_returned: 'Devuelta en parte',
};

/** Filtro de la página «Cedidos» por la fianza («Devuelta» incluye la devuelta en parte). */
export const UnitCessionDepositFilterEnum = z.enum(['none', 'pending', 'received', 'returned']);
export type UnitCessionDepositFilter = z.infer<typeof UnitCessionDepositFilterEnum>;

export const UNIT_CESSION_DEPOSIT_FILTER_LABELS: Record<UnitCessionDepositFilter, string> = {
  none: 'Sin fianza',
  pending: 'Pendiente de recibir',
  received: 'Recibida (en tu poder)',
  returned: 'Devuelta',
};

export interface UnitCessionDepositState {
  /** Null = sin fianza. */
  amount: number | null;
  /** Día en que se recibió; con importe y null = pendiente. */
  receivedOn: string | null;
  returnedOn: string | null;
  /** Lo devuelto; null con `returnedOn` = todo. */
  returnedAmount: number | null;
}

/** Estado de la fianza: un importe de 0 cuenta como sin fianza. */
export function cessionDepositStatus(d: UnitCessionDepositState): UnitCessionDepositStatus {
  if (d.amount === null || d.amount <= 0) return 'none';
  if (d.receivedOn === null) return 'pending';
  if (d.returnedOn === null) return 'received';
  const back = d.returnedAmount ?? d.amount;
  return Math.round(back * 100) < Math.round(d.amount * 100) ? 'partially_returned' : 'returned';
}

/** Lo que el propietario tiene en su poder de esta fianza (recibida y sin devolver). */
export function cessionDepositHeld(d: UnitCessionDepositState): number {
  return cessionDepositStatus(d) === 'received' ? (d.amount ?? 0) : 0;
}

/** Lo que se quedó al devolver menos (0 si se devolvió entera o no se ha devuelto). */
export function cessionDepositKept(d: UnitCessionDepositState): number {
  if (cessionDepositStatus(d) !== 'partially_returned') return 0;
  return Math.round(((d.amount ?? 0) - (d.returnedAmount ?? 0)) * 100) / 100;
}

/**
 * ¿Es coherente la fianza? `today` en AAAA-MM-DD (zona del local). Devuelve el
 * código y el mensaje del primer problema, o null.
 */
export function cessionDepositIssue(
  d: UnitCessionDepositState,
  today: string,
): { code: string; message: string } | null {
  if (d.amount === null && (d.receivedOn || d.returnedOn || d.returnedAmount !== null)) {
    return { code: 'deposit_amount_required', message: 'Indica el importe de la fianza' };
  }
  if (d.receivedOn && d.receivedOn > today) {
    return {
      code: 'deposit_date_in_future',
      message: 'La fecha en que se recibió no puede ser posterior a hoy',
    };
  }
  if (d.returnedOn && d.returnedOn > today) {
    return {
      code: 'deposit_date_in_future',
      message: 'La fecha de devolución no puede ser posterior a hoy',
    };
  }
  if (d.returnedAmount !== null && !d.returnedOn) {
    return {
      code: 'deposit_returned_on_required',
      message: 'Indica el día en que devolviste la fianza',
    };
  }
  if (d.returnedOn && !d.receivedOn) {
    return {
      code: 'deposit_not_received',
      message: 'No se puede marcar devuelta una fianza que no se ha recibido',
    };
  }
  if (d.returnedOn && d.receivedOn && d.returnedOn < d.receivedOn) {
    return {
      code: 'deposit_returned_before_received',
      message: 'La devolución no puede ser anterior al día en que se recibió',
    };
  }
  if (
    d.returnedAmount !== null &&
    d.amount !== null &&
    Math.round(d.returnedAmount * 100) > Math.round(d.amount * 100)
  ) {
    return {
      code: 'deposit_returned_too_much',
      message: 'No se puede devolver más de lo que se recibió',
    };
  }
  return null;
}

/** Importe en euros con dos decimales como mucho, de 0 al máximo. */
export const cessionDepositAmount = z
  .number({ invalid_type_error: 'Indica el importe' })
  .min(0, 'El importe no puede ser negativo')
  .max(UNIT_CESSION_DEPOSIT_MAX, `Como mucho ${UNIT_CESSION_DEPOSIT_MAX.toLocaleString('es-ES')} €`)
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'Como mucho dos decimales');

export const cessionDepositNotes = z.string().trim().max(500, 'Nota demasiado larga');

export interface UnitCessionDepositSummaryDto {
  /** Recibidas y sin devolver (en curso y terminadas): lo que tienes en tu poder. */
  held: { count: number; amount: number };
  /** En curso, acordadas y sin recibir. */
  pending: { count: number; amount: number };
  /** Terminadas con la fianza recibida y sin devolver (están dentro de `held`). */
  toReturn: { count: number; amount: number };
}
