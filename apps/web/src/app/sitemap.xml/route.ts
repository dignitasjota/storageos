import {
  PLATFORM_CODE_TEXTS_UPDATED_ON,
  VERIFACTU_DECLARATIONS,
  latestDate,
  platformBlogSitemapUrls,
  renderSitemap,
  type LegalSlug,
  type SitemapUrl,
} from '@storageos/shared';

import { fetchLegalDoc } from '@/lib/legal';
import { fetchPlatformBlogPosts } from '@/lib/marketing/blog';
import { FEATURE_PAGES, SOLUTION_PAGES, marketingPageHref } from '@/lib/marketing/pages';
import { fetchPublicPlans } from '@/lib/platform-plans';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/** URL pública del sitio (para URLs absolutas en el sitemap). */
function siteUrl(): string {
  // `||` y no `??`: el `ARG` del Dockerfile deja la variable vacía si no se pasa.
  return (
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXT_PUBLIC_WEB_URL ||
    'https://trasteros.pro'
  ).replace(/\/$/, '');
}

/**
 * Sitemap de la plataforma: la portada, las páginas legales y las herramientas
 * públicas. Las webs de los negocios no van aquí (SEO web D4). Se regenera cada hora. Ruta propia (no `sitemap.ts`) para escribir
 * los elementos en el orden que exige el esquema.
 */
export const revalidate = 3600;

/**
 * Fecha de los textos que viven en el código (ver `PLATFORM_CODE_TEXTS_UPDATED_ON`).
 * Antes era la del despliegue, que además nunca llegaba (`next.config.mjs` tenía
 * dos claves `env` y la segunda pisaba a la primera).
 */
const CODE_TEXTS = PLATFORM_CODE_TEXTS_UPDATED_ON;

/**
 * Página legal: la fecha en que se guardó el texto en el panel; si sigue el de
 * serie (sin guardar), la de los textos del código.
 */
async function legalLastmod(slug: LegalSlug): Promise<string | undefined> {
  const doc = await fetchLegalDoc(slug);
  return latestDate([doc.updatedAt ?? CODE_TEXTS]);
}

export async function GET(): Promise<Response> {
  const base = siteUrl();
  const [blogPosts, website, plans, terms, privacy, cookies, deletion] = await Promise.all([
    fetchPlatformBlogPosts(),
    fetchPlatformWebsite(),
    fetchPublicPlans(),
    legalLastmod('terms'),
    legalLastmod('privacy'),
    legalLastmod('cookies'),
    legalLastmod('data-deletion'),
  ]);
  // `lastmod` real de cada página (SEO M11): la fecha en que cambió lo que
  // enseña (los textos del código; lo que se guarda en el panel; el catálogo
  // de planes; las entradas del blog). Nunca «ahora» ni la del despliegue.
  const deployed = latestDate([CODE_TEXTS]);
  // La portada y /precios enseñan textos y ajustes del panel (Web de TrasterOS).
  const site = latestDate([CODE_TEXTS, website.updatedAt]);
  const prices = latestDate([site, ...(plans ?? []).map((p) => p.updatedAt)]);
  const blog = latestDate([CODE_TEXTS, ...blogPosts.map((p) => p.updatedAt)]);
  const declaration = latestDate(VERIFACTU_DECLARATIONS.map((d) => d.signedOn));
  const at = (lastmod: string | undefined) => (lastmod ? { lastmod } : {});
  const urls: SitemapUrl[] = [
    { loc: `${base}/`, ...at(latestDate([site, prices])), changefreq: 'weekly', priority: 1 },
    { loc: `${base}/precios`, ...at(prices), changefreq: 'weekly', priority: 0.9 },
    { loc: `${base}/funcionalidades`, ...at(deployed), changefreq: 'monthly', priority: 0.8 },
    ...FEATURE_PAGES.map((p) => ({
      loc: `${base}${marketingPageHref(p)}`,
      ...at(deployed),
      changefreq: 'monthly' as const,
      priority: 0.8,
    })),
    { loc: `${base}/soluciones`, ...at(deployed), changefreq: 'monthly', priority: 0.7 },
    ...SOLUTION_PAGES.map((p) => ({
      loc: `${base}${marketingPageHref(p)}`,
      ...at(deployed),
      changefreq: 'monthly' as const,
      priority: 0.8,
    })),
    {
      loc: `${base}/calculadora-rentabilidad-trasteros`,
      ...at(deployed),
      changefreq: 'monthly',
      priority: 0.7,
    },
    { loc: `${base}/blog`, ...at(blog), changefreq: 'weekly', priority: 0.7 },
    // Solo las publicadas, con su última modificación (`lastmod`).
    ...platformBlogSitemapUrls(blogPosts, base),
    { loc: `${base}/terminos`, ...at(terms), changefreq: 'yearly', priority: 0.3 },
    { loc: `${base}/privacidad`, ...at(privacy), changefreq: 'yearly', priority: 0.3 },
    { loc: `${base}/cookies`, ...at(cookies), changefreq: 'yearly', priority: 0.3 },
    { loc: `${base}/eliminar-datos`, ...at(deletion), changefreq: 'yearly', priority: 0.2 },
    {
      loc: `${base}/declaracion-responsable`,
      ...at(declaration),
      changefreq: 'yearly',
      priority: 0.2,
    },
  ];
  // Ningún negocio va en el sitemap de la plataforma (SEO web D4): `/s/<slug>`
  // redirige 308 a su dominio propio o a su subdominio, que no se indexa. Con
  // dominio propio, su web va en el sitemap de su dominio (`tenant-seo`).
  return new Response(renderSitemap(urls), {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
