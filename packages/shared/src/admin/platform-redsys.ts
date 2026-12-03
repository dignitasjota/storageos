import { z } from 'zod';

/**
 * Pago de la suscripción de un tenant con el TPV (Redsys) de la plataforma.
 * La configuración del TPV usa los mismos esquemas que el Redsys de los
 * tenants (`UpdateRedsysSettingsSchema` / `RedsysSettingsDto`).
 */

/** Lo que ve el tenant en Suscripción para pagar con tarjeta o Bizum. */
export interface TenantRedsysPaymentOptionsDto {
  /** Se le puede ofrecer el pago con el TPV de la plataforma. */
  available: boolean;
  cardEnabled: boolean;
  bizumEnabled: boolean;
  /** Importe de un mes (IVA incluido; con el cobro automático, también los extras). */
  amount: number;
  /** Meses vencidos sin pagar (1 si está al día): puede pagarlos de una vez. */
  monthsOwed: number;
  /** Meses que se pueden pagar de una vez (un plan por trastero, solo los que debe). */
  maxMonths: number;
  currency: string;
  /** Fin del periodo pagado: el pago lo extiende un mes desde aquí. */
  currentPeriodEnd: string | null;
  /** La suscripción tiene un pago pendiente. */
  pastDue: boolean;
  planName: string | null;
  /** El TPV admite guardar la tarjeta y cobrar solo cada mes. */
  cardOnFileAvailable: boolean;
  /** La suscripción se cobra sola con la tarjeta guardada. */
  autoCharge: boolean;
  savedCard: {
    last4: string | null;
    brand: string | null;
    expMonth: number | null;
    expYear: number | null;
    /** Motivo del último cobro automático rechazado. */
    lastError: string | null;
  } | null;
  /**
   * Importe de cada opción de «Pagar N meses» (el primero, un mes), tal como
   * lo cobra el TPV: con un cupón de cuotas limitadas no es la cuota por N.
   */
  monthOptions: { months: number; amount: number }[];
  /**
   * Lo mismo si guarda la tarjeta: desde ese pago la cuota lleva también los
   * extras (van en el mismo cargo del cobro automático).
   */
  monthOptionsWithCard: { months: number; amount: number }[];
  /**
   * Hay una tarjeta guardada pero el cobro automático está parado porque el
   * TPV o el pago por referencia están apagados: puede pagar a mano o quitarla.
   */
  autoChargePaused: boolean;
  /**
   * Cobro automático en marcha: `charging` (esperando al banco), `unanswered`
   * (sin respuesta del banco; lo revisamos) o `retrying` (el banco lo rechazó y
   * se reintenta el día `nextAttemptAt`).
   */
  pendingCharge: {
    state: 'charging' | 'unanswered' | 'retrying';
    nextAttemptAt: string | null;
  } | null;
  /**
   * Domiciliado con cuotas impagadas (adeudos devueltos o fuera de las
   * remesas): puede pagarlas con tarjeta o Bizum; no se guarda la tarjeta.
   */
  sepaArrears?: boolean;
  /** Por qué no se ofrece (cuando `available` es false). */
  reason:
    | 'not_configured'
    | 'not_manual'
    | 'free_plan'
    | 'exempt'
    | 'no_subscription'
    | 'cancelled'
    | null;
}

/** «Se cobró» / «No se cobró» de un cobro automático sin respuesta del banco. */
export const ResolveRedsysChargeSchema = z.object({ charged: z.boolean() });
export type ResolveRedsysChargeInput = z.infer<typeof ResolveRedsysChargeSchema>;

/**
 * Devolución o contracargo de un pago de la suscripción hecho por Redsys
 * (hecho en el panel del banco). Sin importe, todo el pago.
 */
export const RedsysRefundSchema = z.object({
  amount: z.number().positive().max(100_000).optional(),
  reason: z.string().trim().min(3).max(300),
});
export type RedsysRefundInput = z.infer<typeof RedsysRefundSchema>;
