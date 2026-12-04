/**
 * Comisión de la plataforma sobre los cobros con tarjeta de los tenants
 * (Stripe Connect). Funciones puras: las usan el cobro, el reembolso y sus
 * pruebas.
 */

/** Comisión de la plataforma en céntimos (redondeo al céntimo). */
export function applicationFeeCents(amountCents: number, pct: number): number {
  if (pct <= 0) return 0;
  return Math.round((amountCents * pct) / 100);
}

/**
 * Comisión que la plataforma devuelve con un reembolso de un pago, en
 * céntimos: la parte proporcional a lo devuelto de ESE pago, calculada sobre el
 * acumulado (lo devuelto hasta ahora incluido este reembolso) para que la suma
 * de varios reembolsos parciales no se desvíe por el redondeo y la comisión
 * devuelta nunca pase de la cobrada. Un pago sin comisión (la fianza que iba
 * en el mismo cargo que su factura) no devuelve nada.
 */
export function applicationFeeRefundCents(args: {
  /** Comisión cobrada en el pago. */
  feeCents: number;
  /** Comisión ya devuelta en reembolsos anteriores. */
  feeRefundedCents: number;
  /** Importe del pago. */
  amountCents: number;
  /** Lo devuelto del pago contando este reembolso. */
  refundedAfterCents: number;
}): number {
  if (args.feeCents <= 0 || args.amountCents <= 0) return 0;
  const refunded = Math.min(Math.max(args.refundedAfterCents, 0), args.amountCents);
  const target =
    refunded >= args.amountCents
      ? args.feeCents
      : Math.round((args.feeCents * refunded) / args.amountCents);
  return Math.max(0, Math.min(target, args.feeCents) - Math.max(args.feeRefundedCents, 0));
}
