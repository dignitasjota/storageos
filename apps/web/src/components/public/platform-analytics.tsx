'use client';

import Script from 'next/script';
import { useEffect, useState } from 'react';

import { CONSENT_EVENT, readConsent, type CookieConsent } from '@/components/public/cookie-consent';
import { useGaGuard } from '@/lib/analytics/ga-guard';
import { gaInitScript } from '@/lib/analytics/ga-init';
import { setPlatformGa4State } from '@/lib/analytics/ga4-context';
import { isStaffBrowser } from '@/lib/tenant-consent';

/**
 * Google Analytics 4 de la web de TrasterOS (ID en panel admin → Web de
 * TrasterOS → SEO). Solo se carga cuando el visitante acepta la analítica y
 * no en el navegador del equipo. Al salir de las páginas públicas (entrar en
 * el panel o en el área de clientes) o al retirar el permiso, se para
 * (`useGaGuard`); los enlaces que llevan al panel o a una página con un enlace
 * secreto se abren con carga completa.
 */
export function PlatformAnalytics({
  measurementId,
  serverEvents = false,
}: {
  measurementId: string;
  /** `sign_up` y `email_verified` los manda el servidor (el navegador no los repite). */
  serverEvents?: boolean;
}) {
  const [allowed, setAllowed] = useState(false);
  const [staff, setStaff] = useState(false);

  useEffect(() => {
    setAllowed(readConsent() === 'all');
    setStaff(isStaffBrowser());
    const onChange = (e: Event) =>
      setAllowed((e as CustomEvent<CookieConsent | null>).detail === 'all');
    window.addEventListener(CONSENT_EVENT, onChange);
    return () => window.removeEventListener(CONSENT_EVENT, onChange);
  }, []);

  const active = allowed && !staff;
  useGaGuard(measurementId, active);
  // El alta (registro) lee de aquí el ID para guardar el identificador de GA4.
  useEffect(() => {
    setPlatformGa4State({ measurementId, serverEvents });
    return () => setPlatformGa4State(null);
  }, [measurementId, serverEvents]);

  if (!active) return null;
  return (
    <>
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}`}
        strategy="afterInteractive"
      />
      <Script id="platform-ga4" strategy="afterInteractive">
        {gaInitScript(measurementId, { anonymize_ip: true })}
      </Script>
    </>
  );
}
