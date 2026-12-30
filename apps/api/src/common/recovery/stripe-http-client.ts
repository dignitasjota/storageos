import Stripe from 'stripe';

import { recoveryBlocksExternal, RecoveryBlockedError } from './recovery-gate';

/**
 * Cliente HTTP del SDK de Stripe con el bloqueo del modo recuperación. Las
 * peticiones de Stripe van por `node:https` (no por `fetch`), así que el guard
 * global de `fetch` no las cubre. Se bloquea aquí, en el transporte, para que
 * cualquier llamada al SDK (también las que hacen los servicios con
 * `getClient()`) falle antes de salir. El `getClient()` en sí no bloquea: se
 * usa en constructores y no debe romper el arranque.
 *
 * Se extiende el cliente nativo (`Object.create`) para conservar sus métodos.
 */
export function recoveryGuardedStripeHttpClient(): ReturnType<typeof Stripe.createNodeHttpClient> {
  const base = Stripe.createNodeHttpClient();
  const guarded = Object.create(base) as typeof base;
  guarded.makeRequest = (...args: Parameters<typeof base.makeRequest>) => {
    if (recoveryBlocksExternal()) {
      return Promise.reject(new RecoveryBlockedError('stripe'));
    }
    return base.makeRequest(...args);
  };
  return guarded;
}
