import { z } from 'zod';

/**
 * Baja pedida por el tenant que paga el plan a mano (transferencia o efectivo).
 * No se da de baja al instante: queda pendiente y se aplica al vencer el periodo
 * pagado, salvo que pague antes (la petición se anula) o la retire.
 */

export const SaasCancelRequestSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type SaasCancelRequestInput = z.infer<typeof SaasCancelRequestSchema>;

export interface SaasCancelRequestDto {
  /** Cuándo la pidió. */
  requestedAt: string;
  reason: string | null;
  /** Día en que se hará efectiva: el fin del periodo ya pagado. */
  effectiveAt: string;
}

export type SaasCancelRejectionCode =
  | 'exempt_account'
  | 'not_manual_billing'
  | 'no_paid_plan'
  | 'trial_not_paying'
  | 'subscription_not_active'
  | 'cancel_request_exists';

export type SaasCancelEligibility =
  | { ok: true }
  | { ok: false; code: SaasCancelRejectionCode; message: string };

export interface SaasCancelEligibilityInput {
  billingExempt: boolean;
  billingMode: string;
  stripeSubscriptionId: string | null;
  planPriceMonthly: number;
  status: string;
  alreadyRequested: boolean;
}

/** ¿Puede este tenant pedir la baja ahora mismo? Sin efectos: solo decide. */
export function saasCancelEligibility(input: SaasCancelEligibilityInput): SaasCancelEligibility {
  if (input.billingExempt) {
    return {
      ok: false,
      code: 'exempt_account',
      message: 'Tu cuenta está exenta de cuota: no hay nada que dar de baja.',
    };
  }
  if (input.billingMode !== 'manual' || input.stripeSubscriptionId) {
    return {
      ok: false,
      code: 'not_manual_billing',
      message:
        'Solo puedes pedir la baja si pagas el plan a mano. Si pagas con Stripe, cancélalo desde «Gestionar suscripción».',
    };
  }
  if (!(input.planPriceMonthly > 0)) {
    return {
      ok: false,
      code: 'no_paid_plan',
      message: 'Tu plan es gratuito: no tiene cuota que dar de baja.',
    };
  }
  if (input.status === 'trial') {
    return {
      ok: false,
      code: 'trial_not_paying',
      message: 'Estás en el periodo de prueba: si no contratas, la cuenta pasa sola a gratuita.',
    };
  }
  if (input.status !== 'active' && input.status !== 'past_due') {
    return {
      ok: false,
      code: 'subscription_not_active',
      message: 'Tu suscripción ya no está activa.',
    };
  }
  if (input.alreadyRequested) {
    return {
      ok: false,
      code: 'cancel_request_exists',
      message: 'Ya has pedido la baja. Puedes retirar la petición si cambias de idea.',
    };
  }
  return { ok: true };
}

/** Fecha efectiva de la baja: el fin del periodo ya pagado. */
export function saasCancelEffectiveAt(currentPeriodEnd: Date): Date {
  return new Date(currentPeriodEnd.getTime());
}

/** ¿Ha llegado ya la fecha efectiva? (la baja se aplica en el cron diario). */
export function saasCancelIsDue(currentPeriodEnd: Date, now: Date): boolean {
  return currentPeriodEnd.getTime() <= now.getTime();
}

/**
 * ¿Un pago manual anula la petición de baja? Solo si extiende el periodo de la
 * suscripción (un cobro puntual de un extra no cuenta como pagar la cuota).
 */
export function saasCancelVoidedByPayment(args: {
  extendsPeriod: boolean;
  hadRequest: boolean;
}): boolean {
  return args.extendsPeriod && args.hadRequest;
}
