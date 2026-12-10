import {
  DEFAULT_PLATFORM_FOOTER,
  DEFAULT_PLATFORM_HOME_TEXTS,
  DEFAULT_PLATFORM_SEO,
  type PlatformWebsiteDto,
} from '@storageos/shared';

import { PLATFORM_WEB_TAG } from '@/lib/platform-web-tag';
import { SERVER_API_URL, internalApiHeaders, serverApiTimeout } from '@/lib/server-api';

const API_URL = SERVER_API_URL;

/**
 * Isotipo blanco de la marca: sin logo subido se pinta con el nombre al lado
 * (los SVG de logo completo de la marca llevan el «os» desplazado).
 */
export const DEFAULT_PLATFORM_ICON = '/brand/icon-white.svg';

const FALLBACK: PlatformWebsiteDto = {
  logoUrl: null,
  contactForm: null,
  footer: DEFAULT_PLATFORM_FOOTER,
  seo: { ...DEFAULT_PLATFORM_SEO, ogImageUrl: null },
  home: DEFAULT_PLATFORM_HOME_TEXTS,
  updatedAt: null,
  contentUpdatedAt: null,
  organization: null,
};

/**
 * Ajustes de la web de TrasterOS (panel admin → Web de TrasterOS). Si la API no
 * responde, o es de una versión anterior sin algún apartado (pasa durante un
 * despliegue, cuando la web se construye contra la API vieja), se completa con
 * los valores por defecto.
 */
export async function fetchPlatformWebsite(): Promise<PlatformWebsiteDto> {
  try {
    const res = await fetch(`${API_URL}/v1/platform-website`, {
      headers: internalApiHeaders(),
      signal: serverApiTimeout(),
      next: { revalidate: 60, tags: [PLATFORM_WEB_TAG] },
    });
    if (res.ok) {
      const data = (await res.json()) as Partial<PlatformWebsiteDto>;
      return {
        logoUrl: data.logoUrl ?? null,
        contactForm: data.contactForm ?? null,
        footer: data.footer ?? FALLBACK.footer,
        seo: { ...FALLBACK.seo, ...(data.seo ?? {}) },
        home: { ...FALLBACK.home, ...(data.home ?? {}) },
        updatedAt: data.updatedAt ?? null,
        contentUpdatedAt: data.contentUpdatedAt ?? null,
        organization: data.organization ?? null,
      };
    }
  } catch {
    /* valores por defecto */
  }
  return FALLBACK;
}
