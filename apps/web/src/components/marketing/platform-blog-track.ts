import { PLATFORM_ATTRIBUTION_KEY, blogCampaign } from '@storageos/shared';

import { recordBlogOrigin } from '@/lib/attribution';
import { trackConversion } from '@/lib/marketing/track';
import { measurementAllowed } from '@/lib/tenant-consent';

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/** Destino de un clic sin datos personales (para GA4). */
function destinationOf(href: string): string {
  if (href.startsWith('/register')) return 'signup';
  if (href.includes('#demo')) return 'demo';
  if (href.startsWith('#') || href.startsWith('/#')) return 'section';
  if (href.startsWith('http')) return 'external';
  const first = href.split(/[/?#]/).filter(Boolean)[0];
  return first ?? 'home';
}

/**
 * Clic en una llamada a la acción de una entrada: evento `blog_cta_click` en
 * GA4 (solo con consentimiento; lo decide `trackConversion`), el clic en la
 * medición propia de la entrada (solo el recuento) y, si la visita no traía
 * origen, la entrada como origen (el alta o el formulario que salgan de aquí
 * se le atribuyen; un origen que ya hubiera no se pisa).
 */
export function trackPlatformBlogCta(postSlug: string | null, type: string, href: string): void {
  if (!postSlug || typeof window === 'undefined') return;
  trackConversion({
    name: 'blog_cta_click',
    postSlug,
    ctaType: type,
    destination: destinationOf(href),
  });
  recordBlogOrigin(PLATFORM_ATTRIBUTION_KEY, blogCampaign(postSlug));
  // «Solo necesarias», el navegador del equipo o un robot: no se cuenta.
  if (!measurementAllowed(PLATFORM_ATTRIBUTION_KEY) || navigator.webdriver) return;
  void fetch(`${API_URL}/v1/platform-blog/${encodeURIComponent(postSlug)}/cta-click`, {
    method: 'POST',
    keepalive: true,
  }).catch(() => undefined);
}
