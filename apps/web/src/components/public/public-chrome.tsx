'use client';

import { usePathname } from 'next/navigation';

import type { UpdatePlatformFooterInput } from '@storageos/shared';
import type { ReactNode } from 'react';

import { CookieBanner } from '@/components/public/cookie-banner';
import { PlatformAnalytics } from '@/components/public/platform-analytics';
import { PublicFooter } from '@/components/public/public-footer';
import { PublicHeader } from '@/components/public/public-header';

/**
 * Marco de las páginas públicas de MARKETING de la plataforma (landing raíz,
 * legales…). Se EXCLUYEN del marco de plataforma:
 * - `/portal/*` (portal del inquilino): tiene su propia cabecera + bottom-nav.
 * - `/s/*` (web pública white-label del tenant), `/book/*` (reserva) y `/sign/*`
 *   (firma del contrato): NO deben mostrar el header/footer ni el login/registro
 *   de la plataforma — son el embudo del operador para sus inquilinos. Cada una
 *   pinta su propio marco (`TenantWebChrome`) con acceso al portal del inquilino.
 *
 * `forcedBare` lo fija el layout (server) cuando el middleware reescribió la
 * petición desde un dominio propio (la raíz `/` → `/s/<slug>`, `/reservar` →
 * `/book/<slug>`…): el rewrite es invisible para el navegador, así que
 * `usePathname()` seguiría viendo `/`/`/reservar` y NO detectaría el caso solo
 * con el prefijo de ruta.
 */
export function PublicChrome({
  children,
  forcedBare = false,
  logoUrl = null,
  hasContact = false,
  hasBlog = false,
  hasStories = false,
  footer = null,
  analyticsId = null,
  analyticsServerEvents = false,
}: {
  children: ReactNode;
  forcedBare?: boolean;
  /** Logo de la web (panel admin → Web de TrasterOS); null = el de la marca. */
  logoUrl?: string | null;
  /** Hay formulario de contacto en la portada (enlace «Contacto»). */
  hasContact?: boolean;
  /** El blog tiene entradas publicadas (enlace «Blog» en la cabecera). */
  hasBlog?: boolean;
  /** Hay casos de éxito publicados (enlace en «Recursos» y en el pie). */
  hasStories?: boolean;
  /** Pie gestionado desde el panel admin; null = el de por defecto. */
  footer?: UpdatePlatformFooterInput | null;
  /** Google Analytics 4 de la web (solo se carga con el consentimiento). */
  analyticsId?: string | null;
  /** `sign_up` y `email_verified` los manda el servidor (Measurement Protocol). */
  analyticsServerEvents?: boolean;
}) {
  const pathname = usePathname();
  const bare =
    forcedBare ||
    pathname?.startsWith('/portal') ||
    pathname?.startsWith('/s/') ||
    pathname?.startsWith('/book/') ||
    pathname?.startsWith('/sign/') ||
    pathname?.startsWith('/sepa-mandate/') ||
    // Valoración y vuelta del pago: las ve el inquilino, con la marca del negocio.
    pathname?.startsWith('/review/') ||
    pathname?.startsWith('/pay/') ||
    pathname?.startsWith('/unsubscribe/') ||
    // Baja del resumen de novedades: sin el menú ni las llamadas a probar.
    pathname?.startsWith('/baja-novedades/') ||
    // Encuesta de satisfacción del enlace del correo: cabecera mínima propia.
    pathname?.startsWith('/nps/') ||
    pathname?.startsWith('/waitlist-confirm/');
  if (bare) {
    return <main className="flex min-h-screen flex-col">{children}</main>;
  }
  return (
    <div className="flex min-h-screen flex-col">
      <PublicHeader
        logoUrl={logoUrl}
        hasContact={hasContact}
        hasBlog={hasBlog}
        hasStories={hasStories}
      />
      <main className="flex-1">{children}</main>
      <PublicFooter
        logoUrl={logoUrl}
        hasContact={hasContact}
        hasStories={hasStories}
        footer={footer}
        analytics={Boolean(analyticsId)}
      />
      <CookieBanner />
      {analyticsId && (
        <PlatformAnalytics measurementId={analyticsId} serverEvents={analyticsServerEvents} />
      )}
    </div>
  );
}
