'use client';

import { tenantPaymentMethod } from '@storageos/shared';
import { useEffect } from 'react';

import { GoogleAnalyticsScript, trackEvent } from '@/app/(public)/s/[slug]/google-analytics';

/**
 * Vuelta del pago con Redsys o Bizum: carga el Google Analytics del negocio
 * (solo con el permiso del visitante; sin él se ve el aviso de cookies) y
 * manda `payment_completed` con la forma de pago. Sin importe, factura ni
 * nada de la operación. Una recarga o volver atrás no lo repiten.
 */
export function RedsysPaidTracker({
  tenantSlug,
  customDomain,
  measurementId,
  method,
}: {
  tenantSlug: string;
  customDomain: string | null;
  measurementId: string | null;
  method: string | undefined;
}) {
  useEffect(() => {
    if (!measurementId) return;
    const nav = performance.getEntriesByType('navigation')[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (nav && nav.type !== 'navigate') return;
    trackEvent(
      'payment_completed',
      { payment_method: tenantPaymentMethod(method), payment_provider: 'redsys' },
      { wait: true },
    );
  }, [measurementId, method]);

  return (
    <GoogleAnalyticsScript measurementId={measurementId} site={{ tenantSlug, customDomain }} />
  );
}
