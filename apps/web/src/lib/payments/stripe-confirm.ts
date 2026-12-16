import { loadStripe } from '@stripe/stripe-js/pure';

/**
 * El banco pide confirmar un cobro (3-D Secure): abre su ventana. El resultado
 * se consulta después en el servidor, haya confirmado o no.
 */
export async function confirmCardPayment(auth: {
  clientSecret: string;
  publishableKey: string;
  stripeAccount: string | null;
}): Promise<void> {
  const stripe = await loadStripe(
    auth.publishableKey,
    auth.stripeAccount ? { stripeAccount: auth.stripeAccount } : undefined,
  );
  if (!stripe) throw new Error('stripe_unavailable');
  await stripe.handleNextAction({ clientSecret: auth.clientSecret });
}
