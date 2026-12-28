/**
 * Suscripción de Stripe (la del aviso o la releída), sin acoplarse al SDK: solo
 * los campos que nos interesan.
 */
export interface StripeSubscriptionLike {
  id: string;
  customer: string | { id: string };
  status: string;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string> | null;
  // En Stripe API 2025+ `current_period_*` ya no está top-level: vive en cada
  // item de `items.data[]`. Conservamos los top-level como fallback por si la
  // cuenta está en una versión antigua.
  current_period_start?: number;
  current_period_end?: number;
  items?: {
    data?: Array<{
      current_period_start?: number;
      current_period_end?: number;
    }>;
  };
}

/** Estados de Stripe de una suscripción que ya no cobra. */
export const TERMINAL_STRIPE_STATUSES = new Set(['canceled', 'incomplete_expired']);

/**
 * ¿Es una suscripción que cobra o puede volver a cobrar? Una `incomplete` aún
 * no ha cobrado nada (su primer pago está a medias) y caduca sola.
 */
export function isLiveStripeStatus(status: string): boolean {
  return status !== 'incomplete' && !TERMINAL_STRIPE_STATUSES.has(status);
}

export function extractSubscriptionPeriod(sub: StripeSubscriptionLike): {
  periodStart: number;
  periodEnd: number;
} {
  // La fuente actual de la API es cada `items.data[].current_period_*`. Con
  // add-ons en modo Stripe hay VARIOS items (plan + add-ons); todos comparten el
  // ciclo de la suscripción, pero no dependemos de `data[0]`: tomamos el item con
  // el `current_period_end` mayor (el ciclo completo del plan).
  const items = sub.items?.data ?? [];
  let periodStart = sub.current_period_start ?? 0;
  let periodEnd = sub.current_period_end ?? 0;
  for (const item of items) {
    if ((item.current_period_end ?? 0) >= periodEnd) {
      periodEnd = item.current_period_end ?? periodEnd;
      periodStart = item.current_period_start ?? periodStart;
    }
  }
  return { periodStart, periodEnd };
}

/** Lo que `syncSubscriptionFromStripe` necesita de una suscripción de Stripe. */
export function subscriptionSyncArgs(sub: StripeSubscriptionLike) {
  const { periodStart, periodEnd } = extractSubscriptionPeriod(sub);
  return {
    stripeSubscriptionId: sub.id,
    stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id ?? ''),
    tenantIdHint: sub.metadata?.tenantId ?? null,
    status: sub.status,
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    planIdHint: sub.metadata?.planId ?? null,
    couponIdHint: sub.metadata?.couponId ?? null,
    billingCycleHint: sub.metadata?.billingCycle ?? null,
  };
}
