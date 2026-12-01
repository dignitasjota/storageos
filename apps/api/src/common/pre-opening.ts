import { todayInTimezone } from './format';

import type { ContractPreOpeningDto } from '@storageos/shared';

/**
 * Contratos que ya han empezado: excluye las reservas anticipadas cuyo local
 * aún no ha abierto (sin acceso, sin facturación recurrente, fuera del MRR).
 * Se combina con `status: { in: ['active', 'ending'] }`.
 */
export const STARTED_CONTRACT_WHERE = {
  NOT: { preOpening: true, preOpeningStartedAt: null },
} as const;

/** ¿Es una reserva anticipada que aún no ha empezado? */
export function isPendingPreOpening(c: {
  preOpening: boolean;
  preOpeningStartedAt: Date | null;
}): boolean {
  return c.preOpening && !c.preOpeningStartedAt;
}

/**
 * ¿Ha vencido ya el plazo de apertura de una reserva? `deadline` es una columna
 * DATE (medianoche UTC del día límite): vence al acabar ese día en la hora del
 * local (`timezone`), no a las 00:00 UTC.
 */
export function preOpeningDeadlinePassed(
  deadline: Date,
  timezone: string,
  now: Date = new Date(),
): boolean {
  return todayInTimezone(timezone, now).getTime() > deadline.getTime();
}

/** Datos de la reserva anticipada para los DTO (null si el contrato no lo es). */
export function preOpeningDto(c: {
  preOpening: boolean;
  preOpeningDateConfirmed: boolean;
  preOpeningDeadline: Date | null;
  preOpeningStartedAt: Date | null;
  startDate: Date;
}): ContractPreOpeningDto | null {
  if (!c.preOpening) return null;
  return {
    dateConfirmed: c.preOpeningDateConfirmed,
    openingDate: c.preOpeningDateConfirmed ? c.startDate.toISOString().slice(0, 10) : null,
    deadline: c.preOpeningDeadline ? c.preOpeningDeadline.toISOString().slice(0, 10) : null,
    startedAt: c.preOpeningStartedAt ? c.preOpeningStartedAt.toISOString() : null,
  };
}

/**
 * Excluye las reservas anticipadas sin fecha de apertura: su `startDate` es la
 * fecha límite (provisional) y no una entrada real (calendario, «Hoy»).
 */
export const CONFIRMED_START_WHERE = {
  NOT: { preOpening: true, preOpeningDateConfirmed: false },
} as const;
