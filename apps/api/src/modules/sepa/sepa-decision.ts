/**
 * Lo que se decide en una remesa de adeudos, para las de los negocios y para
 * las de la plataforma. Funciones puras: cada vía lee y escribe sus tablas.
 */
import { returnCodeLabel, SepaReturnCodeEnum } from '@storageos/shared';

import { isRejectedStatus, type Pain002Report } from './sepa-pain002';

/** Una confirmación cortada se puede reanudar pasado este tiempo. */
export const REMITTANCE_RESUME_AFTER_MS = 5 * 60_000;

export type SepaSide = 'tenant' | 'platform';

export interface BankEntry {
  endToEndId: string;
  status: string | null;
  code: string | null;
  text: string | null;
}

/** El banco rechaza la remesa entera (o un bloque FRST/RCUR). */
export function isWholeRejected(report: Pain002Report): boolean {
  return (
    isRejectedStatus(report.groupStatus) ||
    report.paymentInfos.some((p) => isRejectedStatus(p.status))
  );
}

/** Las referencias que trae el fichero. */
export function bankEntries(report: Pain002Report): BankEntry[] {
  return report.transactions.map((t) => ({
    endToEndId: t.endToEndId,
    status: t.status,
    code: t.reasonCode,
    text: t.reasonText,
  }));
}

/**
 * Las referencias de un rechazo que no lista los adeudos: las de `items` que
 * caen en la remesa o en el bloque rechazado.
 */
export function wholeRejectedEntries(
  report: Pain002Report,
  items: { endToEndId: string; sequenceType: string }[],
): BankEntry[] {
  const out: BankEntry[] = [];
  for (const item of items) {
    const block = report.paymentInfos.find((p) => p.id?.endsWith(`-${item.sequenceType}`));
    const rejected =
      isRejectedStatus(report.groupStatus) || isRejectedStatus(block?.status ?? null);
    if (!rejected) continue;
    out.push({
      endToEndId: item.endToEndId,
      status: 'RJCT',
      code: block?.reasonCode ?? report.groupReasonCode,
      text: null,
    });
  }
  return out;
}

/** El motivo del banco: el código que se guarda y el texto legible. */
export function bankReason(entry: { code: string | null; text: string | null }) {
  const known = SepaReturnCodeEnum.safeParse(entry.code);
  const knownCode = known.success ? known.data : null;
  const label = (knownCode ? returnCodeLabel(knownCode) : null) ?? entry.code;
  return {
    /** El código si es de los conocidos. */
    knownCode,
    /** El que se anota en el adeudo (también uno desconocido). */
    returnCode: knownCode ?? entry.code,
    detail: [label, entry.text].filter(Boolean).join(' · '),
  };
}

export type SepaBankAction =
  | 'reject'
  | 'return'
  | 'return_unapplied'
  | 'accept'
  | 'already'
  | 'unmatched';

export interface SepaBankItem {
  status: string;
  /** Cobrado sin aplicar que ya se resolvió (solo remesas de negocios). */
  unappliedResolved?: boolean;
  /** Su remesa está cancelada (solo la plataforma lo mira). */
  remittanceCancelled?: boolean;
}

/**
 * Qué hacer con un adeudo de la respuesta del banco. Las dos vías coinciden con
 * un adeudo pendiente o cobrado que el banco rechaza; difieren en el resto:
 * - negocios: lo aceptado cuenta como aceptado sin buscar el adeudo; uno
 *   cancelado que se rechaza, ya tratado; y existe «cobrado sin aplicar».
 * - plataforma: un adeudo cancelado (o de una remesa cancelada) queda sin
 *   casar, y lo aceptado solo cuenta si seguía pendiente.
 */
export function decideSepaBankAction(
  side: 'platform',
  rejected: boolean,
  item: SepaBankItem | null,
): Exclude<SepaBankAction, 'return_unapplied'>;
export function decideSepaBankAction(
  side: SepaSide,
  rejected: boolean,
  item: SepaBankItem | null,
): SepaBankAction;
export function decideSepaBankAction(
  side: SepaSide,
  rejected: boolean,
  item: SepaBankItem | null,
): SepaBankAction {
  if (side === 'platform') {
    if (!item || item.remittanceCancelled || item.status === 'cancelled') return 'unmatched';
    if (!rejected) return item.status === 'pending' ? 'accept' : 'already';
  } else {
    if (!rejected) return 'accept';
    if (!item) return 'unmatched';
    if (item.status === 'unapplied') {
      return item.unappliedResolved ? 'already' : 'return_unapplied';
    }
  }
  if (item.status === 'pending') return 'reject';
  if (item.status === 'collected') return 'return';
  return 'already';
}

/** Antes del día del cargo no se registra el resultado de una remesa. */
export function isBeforeCollectionDay(
  remittanceStatus: string,
  today: string,
  collectionDay: string,
): boolean {
  return remittanceStatus === 'generated' && today < collectionDay;
}

/**
 * Si la remesa no estaba sin confirmar: ¿se puede reanudar una confirmación
 * cortada a medias? (con adeudos pendientes y pasados unos minutos).
 */
export function decideConfirmationResume(args: {
  status: string;
  confirmedAt: Date | null;
  pendingItems: number;
  now?: number;
}): 'resume' | 'in_progress' | 'closed' {
  const { status, confirmedAt, pendingItems } = args;
  if (status !== 'confirmed' || !confirmedAt || pendingItems <= 0) return 'closed';
  return (args.now ?? Date.now()) - confirmedAt.getTime() < REMITTANCE_RESUME_AFTER_MS
    ? 'in_progress'
    : 'resume';
}
