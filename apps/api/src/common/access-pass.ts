/**
 * Pases de usos limitados (visita, nocturno): un «uso» es una visita, no una
 * puerta. Desde el primer uso vale en todas sus puertas durante este tiempo.
 */
export const PASS_VISIT_MINUTES = 30;

interface PassLike {
  maxUses: number | null;
  usesCount: number;
  firstUsedAt: Date | null;
}

export function passVisitStart(now = new Date()): Date {
  return new Date(now.getTime() - PASS_VISIT_MINUTES * 60_000);
}

export function withinPassVisit(c: PassLike, now = new Date()): boolean {
  return !!c.firstUsedAt && c.firstUsedAt > passVisitStart(now);
}

export function isPassSpent(c: PassLike, now = new Date()): boolean {
  return c.maxUses != null && c.usesCount >= c.maxUses && !withinPassVisit(c, now);
}
