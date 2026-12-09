'use client';

import {
  PLATFORM_ATTRIBUTION_KEY,
  successStoryCampaign,
  type SuccessStoryEvent,
} from '@storageos/shared';
import Link from 'next/link';
import { useEffect, type ReactNode } from 'react';

import { recordBlogOrigin } from '@/lib/attribution';
import { trackConversion } from '@/lib/marketing/track';
import { measurementAllowed } from '@/lib/tenant-consent';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/** Una visita por navegador y caso cada 30 minutos (en el propio navegador). */
const VISIT_WINDOW_MS = 30 * 60_000;

/**
 * Cuenta en la medición propia del caso (solo el recuento del día). No cuenta
 * con «Solo necesarias», en el navegador del equipo ni con un robot.
 */
function send(storySlug: string, type: SuccessStoryEvent): void {
  if (!measurementAllowed(PLATFORM_ATTRIBUTION_KEY) || navigator.webdriver) return;
  void fetch(`${API_URL}/v1/platform-success-stories/${encodeURIComponent(storySlug)}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type }),
    keepalive: true,
  }).catch(() => undefined);
}

/** Visita al caso publicado (sin datos de quien visita). */
export function SuccessStoryVisit({ storySlug }: { storySlug: string }) {
  useEffect(() => {
    const key = `storageos.story-visit.${storySlug}`;
    try {
      const last = Number(window.sessionStorage.getItem(key) ?? 0);
      if (Date.now() - last < VISIT_WINDOW_MS) return;
      window.sessionStorage.setItem(key, String(Date.now()));
    } catch {
      // Sin almacenamiento: se cuenta la visita igual.
    }
    send(storySlug, 'visit');
  }, [storySlug]);
  return null;
}

const CTA_EVENTS = {
  demo: 'demo_click',
  trial: 'trial_click',
  website: 'website_click',
} as const satisfies Record<string, SuccessStoryEvent>;

/**
 * «Pide una demo», «Prueba gratis» o «Visitar su web» de un caso: lo cuenta,
 * manda el evento de GA4 (solo con consentimiento) y, si la visita no traía
 * origen, deja el caso como origen (el registro o la demo que salgan de aquí se
 * le atribuyen). Sin `storySlug` (vista previa) es un enlace sin más.
 */
export function SuccessStoryCtaLink({
  storySlug,
  type,
  href,
  className,
  children,
}: {
  storySlug: string | null;
  type: keyof typeof CTA_EVENTS;
  href: string;
  className?: string;
  children: ReactNode;
}) {
  const onClick = () => {
    if (!storySlug) return;
    trackConversion({ name: 'success_story_click', storySlug, ctaType: type });
    if (type !== 'website') {
      recordBlogOrigin(PLATFORM_ATTRIBUTION_KEY, successStoryCampaign(storySlug), 'casos-de-exito');
    }
    send(storySlug, CTA_EVENTS[type]);
  };
  if (type === 'website') {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        onClick={onClick}
      >
        {children}
      </a>
    );
  }
  return (
    <Link href={href} className={className} onClick={onClick}>
      {children}
    </Link>
  );
}
