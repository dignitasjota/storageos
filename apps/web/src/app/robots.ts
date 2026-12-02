import { platformRobotsRules } from '@storageos/shared';

import type { MetadataRoute } from 'next';

import { fetchPlatformWebsite } from '@/lib/platform-website';

function siteUrl(): string {
  // `||` y no `??`: el `ARG` del Dockerfile deja la variable vacía si no se
  // pasa. El mismo respaldo que el resto de la web.
  return (
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXT_PUBLIC_WEB_URL ||
    'https://trasteros.pro'
  ).replace(/\/$/, '');
}

/**
 * robots.txt de la plataforma. No bloquea ninguna página: lo que no debe salir
 * en Google lleva `noindex` (ver `WEB_NOINDEX_PREFIXES`), y Google tiene que
 * poder leerlo. Con la indexación apagada (panel admin → Web de TrasterOS →
 * SEO), todo bloqueado salvo la portada y `/s/` (`platformRobotsRules`).
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
  const base = siteUrl();
  const { seo } = await fetchPlatformWebsite();
  return {
    rules: platformRobotsRules(seo.indexable),
    sitemap: `${base}/sitemap.xml`,
  };
}
