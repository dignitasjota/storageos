'use client';

import { tenantPaymentContext, tenantPaymentMethod } from '@storageos/shared';
import { useEffect } from 'react';

import { GoogleAnalyticsScript } from '@/app/(public)/s/[slug]/google-analytics';
import { takePurchase } from '@/lib/analytics/pending-purchase';
import { trackPurchase } from '@/lib/analytics/tenant-track';

/** La vuelta viene del TPV: su dirección no es una fuente de tráfico. */
const GA_CONFIG = { ignore_referrer: 'true' };

const SEEN_PREFIX = 'storageos.redsys.return.';

/** ¿Ya se contó esta vuelta (`r`) en este navegador? Si no, la marca. */
function alreadyCounted(ref: string | undefined): boolean {
  if (!ref || !/^[a-f0-9]{8,32}$/.test(ref)) return false;
  try {
    if (window.localStorage.getItem(SEEN_PREFIX + ref)) return true;
    window.localStorage.setItem(SEEN_PREFIX + ref, String(Date.now()));
  } catch {
    // Sin almacenamiento: vale con mirar el tipo de navegación.
  }
  return false;
}

/**
 * Vuelta del pago con Redsys o Bizum: carga el Google Analytics del negocio
 * (solo con el permiso del visitante; sin él se ve el aviso de cookies) y,
 * si es el primer pago de una contratación (`c=booking`, lo decide el API),
 * manda `purchase` con lo que se guardó antes de ir al banco (importe sin IVA ni
 * fianza, tamaño y meses). Las cuotas y otras facturas no cuentan. Una recarga,
 * volver atrás o volver a abrir la dirección no lo repiten (`r`, de un solo
 * uso). Si el visitante acepta las cookies estando en la página, se manda
 * entonces. El origen de la visita no se pierde: el TPV no cuenta como fuente
 * (`ignore_referrer`). Si el negocio tiene la clave de Measurement Protocol,
 * el pago lo manda el servidor al confirmarse (`serverConversion`) y aquí no
 * se repite: la página solo mide la visita.
 */
export function RedsysPaidTracker({
  tenantSlug,
  customDomain,
  measurementId,
  method,
  context,
  returnRef,
  serverConversion = false,
}: {
  tenantSlug: string;
  customDomain: string | null;
  measurementId: string | null;
  method: string | undefined;
  context: string | undefined;
  returnRef: string | undefined;
  /** El primer pago lo manda el servidor (no se cuenta dos veces). */
  serverConversion?: boolean;
}) {
  useEffect(() => {
    if (!measurementId || serverConversion) return;
    if (tenantPaymentContext(context) !== 'booking') return;
    const nav = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (nav && nav.type !== 'navigate') return;
    if (alreadyCounted(returnRef)) return;
    const purchase = takePurchase(tenantSlug);
    if (purchase) {
      trackPurchase(purchase, { method: tenantPaymentMethod(method), provider: 'redsys' });
    }
  }, [tenantSlug, measurementId, method, context, returnRef, serverConversion]);

  return (
    <GoogleAnalyticsScript
      measurementId={measurementId}
      site={{ tenantSlug, customDomain }}
      gaConfig={GA_CONFIG}
    />
  );
}
