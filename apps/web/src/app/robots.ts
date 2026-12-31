import { platformRobotsRules } from '@storageos/shared';

import type { MetadataRoute } from 'next';

import { IS_STAGING } from '@/lib/app-env';
import { platformSiteUrl } from '@/lib/marketing/site';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/**
 * robots.txt de la plataforma. No bloquea ninguna página: lo que no debe salir
 * en Google lleva `noindex` (ver `WEB_NOINDEX_PREFIXES`), y Google tiene que
 * poder leerlo. Con la indexación apagada (panel admin → Web de TrasterOS →
 * SEO), todas las páginas de TrasterOS llevan `noindex` en sus metadatos.
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
  // Staging: nada para los buscadores (además, toda respuesta lleva `noindex`).
  if (IS_STAGING) return { rules: { userAgent: '*', disallow: '/' } };
  const { seo } = await fetchPlatformWebsite();
  return {
    rules: platformRobotsRules(seo.indexable),
    sitemap: `${platformSiteUrl()}/sitemap.xml`,
  };
}
