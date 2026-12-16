'use client';

import { contactKindFromHref } from '@storageos/shared';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';

import { trackContactClick } from '@/lib/analytics/tenant-track';
import {
  captureClickIds,
  recordVisit,
  setAttributionEnabled,
  trackWebEvent,
} from '@/lib/attribution';
import { TENANT_CONSENT_EVENT } from '@/lib/tenant-consent';

/**
 * Anota de dónde viene el visitante al entrar en la web del tenant, cada
 * página que ve y los clics de contacto (llamar, WhatsApp, email, cómo llegar),
 * sin tocar las plantillas: se miran los enlaces pulsados. Es también el único
 * sitio que manda a Google Analytics los clics de llamar, de WhatsApp y
 * de cómo llegar (`click_phone`, `click_whatsapp`, `click_directions`), con los mismos parámetros en todas las
 * plantillas, la ficha del local, el blog y la reserva.
 */
export function AttributionRecorder({
  slug,
  attribution = true,
}: {
  slug: string;
  /** Guardar de dónde llega el visitante (lo puede apagar el negocio). */
  attribution?: boolean;
}) {
  const pathname = usePathname();

  useEffect(() => {
    setAttributionEnabled(slug, attribution);
    recordVisit(slug);
    captureClickIds(slug);
    trackWebEvent(slug, 'page_view');
  }, [slug, pathname, attribution]);

  // Si acepta las cookies estando aún en la página del anuncio, se guarda el clic.
  useEffect(() => {
    const onConsent = () => captureClickIds(slug);
    window.addEventListener(TENANT_CONSENT_EVENT, onConsent);
    return () => window.removeEventListener(TENANT_CONSENT_EVENT, onConsent);
  }, [slug]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.('a[href]');
      const href = link?.getAttribute('href');
      if (!href) return;
      const kind = contactKindFromHref(href);
      if (kind) trackWebEvent(slug, kind);
      trackContactClick(href);
    };
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, [slug]);

  return null;
}
