import { addMonthsUtc, periodsOwed } from './platform-due';

/**
 * Cuándo se da de baja un extra que se cancela (mejora 6: baja al final del
 * mes pagado). Puro: lo decide con lo que se le pasa.
 *
 *  - `now`: se quita ya. En prueba o en solo lectura (no se le cobra), exento,
 *    recién contratado sin ningún cobro (un error al contratar no cuesta un
 *    mes) o sin nada pagado por delante. Lo que deba se queda anotado
 *    (decisión 9).
 *  - `scheduled`: sigue activo hasta `cancelAt` (el final del mes pagado o del
 *    mes empezado, que se paga: decisión 17) y no se cobra nada que empiece
 *    desde entonces. `nextChargeAt` es lo que queda en la fila: desde cuándo
 *    debe aparte (null = no debe nada aparte). `dropStripeLine`: se quita ya la
 *    línea de Stripe sin abono (el periodo ya está cobrado) para que Stripe no
 *    lo cobre en la renovación.
 */
export type AddonCancelPlan =
  | { kind: 'now' }
  | { kind: 'scheduled'; cancelAt: Date; nextChargeAt: Date | null; dropStripeLine: boolean };

export interface AddonCancelInput {
  /** Cómo se cobra el extra: línea de Stripe o a mano / con la cuota. */
  rowBillingMode: string;
  nextChargeAt: Date | null;
  createdAt: Date;
  /** Cómo paga la cuota: `sepa` y `redsys` llevan los extras en el cargo. */
  subscriptionBillingMode: string | null;
  /** Fin del periodo pagado de la cuota. */
  currentPeriodEnd: Date | null;
  /** Se le cobra (ni en prueba, ni en solo lectura, ni exento). */
  charging: boolean;
  /** Contratado hace menos de un día y sin ningún cobro desde entonces. */
  recentWithoutCharges: boolean;
  /** En la cuota: ya entró en algún cargo (pago del plan o adeudo) desde que se contrató. */
  enteredCuotaCharge: boolean;
}

/** Primer fin de cuota mensual que aún no ha llegado (desde el fin del periodo pagado). */
export function nextCuotaBoundary(currentPeriodEnd: Date, now: Date): Date {
  if (currentPeriodEnd.getTime() > now.getTime()) return currentPeriodEnd;
  let k = 1;
  while (k < 1200 && addMonthsUtc(currentPeriodEnd, k).getTime() <= now.getTime()) k++;
  return addMonthsUtc(currentPeriodEnd, k);
}

export function addonCancelPlan(input: AddonCancelInput, now: Date): AddonCancelPlan {
  if (!input.charging || input.recentWithoutCharges) return { kind: 'now' };

  // Línea de Stripe: Stripe ya cobró el periodo en curso por adelantado.
  if (input.rowBillingMode === 'stripe') {
    const end = input.currentPeriodEnd;
    if (!end || end.getTime() <= now.getTime()) return { kind: 'now' };
    return { kind: 'scheduled', cancelAt: end, nextChargeAt: end, dropStripeLine: true };
  }

  const next = input.nextChargeAt;
  const inCuota =
    input.subscriptionBillingMode === 'sepa' || input.subscriptionBillingMode === 'redsys';

  if (inCuota) {
    if (!input.currentPeriodEnd) return { kind: 'now' };
    const boundary = nextCuotaBoundary(input.currentPeriodEnd, now);
    // Pagado a mano por adelantado: hasta esa fecha no se debe nada; si acaba
    // antes de la baja, el resto se debe aparte (la cuota ya no lo lleva).
    if (next && next.getTime() > now.getTime()) {
      const cancelAt = next.getTime() > boundary.getTime() ? next : boundary;
      return { kind: 'scheduled', cancelAt, nextChargeAt: next, dropStripeLine: false };
    }
    // Ya va en la cuota pagada (o en un adeudo): hasta el final de ese periodo.
    if (input.enteredCuotaCharge) {
      return { kind: 'scheduled', cancelAt: boundary, nextChargeAt: null, dropStripeLine: false };
    }
    // Contratado después de la última cuota y nunca cobrado: el mes empezado
    // se debe (decisión 17) y se paga aparte; sigue activo hasta esa fecha.
    return {
      kind: 'scheduled',
      cancelAt: boundary,
      nextChargeAt: next ?? input.createdAt,
      dropStripeLine: false,
    };
  }

  // Aparte (pago a mano): hasta el final de lo pagado o del mes empezado.
  if (!next) return { kind: 'now' };
  if (next.getTime() > now.getTime()) {
    return { kind: 'scheduled', cancelAt: next, nextChargeAt: next, dropStripeLine: false };
  }
  const owed = periodsOwed(next, now, 1, false);
  return {
    kind: 'scheduled',
    cancelAt: addMonthsUtc(next, owed),
    nextChargeAt: next,
    dropStripeLine: false,
  };
}
