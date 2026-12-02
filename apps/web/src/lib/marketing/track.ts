import {
  platformEventParams,
  shouldSendPlatformEvent,
  type PlatformEvent,
} from '@storageos/shared';

import { readConsent } from '@/components/public/cookie-consent';
import { platformGa4State } from '@/lib/analytics/ga4-context';

type Gtag = (...args: unknown[]) => void;

function gtagOf(): Gtag | undefined {
  return (window as unknown as { gtag?: Gtag }).gtag;
}

/** Cuánto se espera a que cargue GA4 (llega justo después de pintar la página). */
const WAIT_STEP_MS = 250;
const WAIT_STEPS = 20;

/**
 * Conversiones de la web de TrasterOS en Google Analytics. Solo se mandan si
 * el visitante aceptó la analítica y hay un ID de GA4 configurado (sin ID no
 * se carga `gtag`), y nunca con datos personales: los parámetros salen de
 * `platformEventParams`, que solo deja identificadores y quita los enlaces
 * secretos de la página.
 *
 * Si GA4 aún no ha cargado (p. ej. la verificación del correo termina antes que
 * el script), se espera unos segundos; si no llega, el evento se descarta.
 */
export function trackConversion(event: PlatformEvent): void {
  if (typeof window === 'undefined') return;
  if (readConsent() !== 'all') return;
  // El alta y la verificación del correo los manda el servidor (Measurement
  // Protocol) cuando la plataforma tiene su clave: no se cuentan dos veces.
  if (
    (event.name === 'sign_up' || event.name === 'email_verified') &&
    platformGa4State()?.serverEvents
  ) {
    return;
  }
  const params = platformEventParams(event, {
    href: window.location.href,
    referrer: document.referrer,
  });
  let tries = 0;
  const send = () => {
    const gtag = gtagOf();
    if (shouldSendPlatformEvent({ consent: readConsent(), hasGtag: Boolean(gtag) })) {
      gtag?.('event', event.name, params);
      return;
    }
    if (readConsent() !== 'all' || ++tries > WAIT_STEPS) return;
    window.setTimeout(send, WAIT_STEP_MS);
  };
  send();
}
