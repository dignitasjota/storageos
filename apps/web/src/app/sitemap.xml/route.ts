import {
  VERIFACTU_DECLARATIONS,
  latestDate,
  legalDocumentDate,
  platformBlogSitemapUrls,
  renderSitemap,
  successStorySitemapUrls,
  type LegalSlug,
  type SitemapUrl,
} from '@storageos/shared';
import { connection } from 'next/server';

import { fetchLegalDoc } from '@/lib/legal';
import { fetchPlatformBlogPosts } from '@/lib/marketing/blog';
import {
  FEATURE_PAGES,
  PLATFORM_PAGES_UPDATED_ON,
  SOLUTION_PAGES,
  marketingPageHref,
} from '@/lib/marketing/pages';
import { platformSiteUrl } from '@/lib/marketing/site';
import { fetchSuccessStories } from '@/lib/marketing/success-stories';
import { fetchPublicPlans } from '@/lib/platform-plans';
import { fetchPlatformWebsite } from '@/lib/platform-website';

/**
 * Sitemap de la plataforma: la portada, las páginas legales y las herramientas
 * públicas. Las webs de los negocios no van aquí (SEO web D4). Ruta propia (no
 * `sitemap.ts`) para escribir los elementos en el orden que exige el esquema.
 *
 * Se calcula en cada petición (`connection()`), con los datos del API en caché
 * 60 s: antes se generaba al compilar (sin API: sin entradas del blog) y esa
 * copia se servía hasta la primera regeneración. Los navegadores y Google lo
 * guardan una hora (`Cache-Control`).
 */

/** Página legal: la fecha en que se guardó en el panel o la de su texto de serie. */
async function legalLastmod(slug: LegalSlug): Promise<string | undefined> {
  const doc = await fetchLegalDoc(slug).catch(() => ({ slug, updatedAt: null }));
  return latestDate([legalDocumentDate(doc)]);
}

export async function GET(): Promise<Response> {
  await connection();
  const base = platformSiteUrl();
  // Sin el blog (API caída), error: Next sigue sirviendo el último sitemap bueno
  // en vez de uno sin entradas.
  const [blogPosts, stories, website, plans, terms, privacy, cookies, deletion] = await Promise.all(
    [
      fetchPlatformBlogPosts(),
      fetchSuccessStories(),
      fetchPlatformWebsite(),
      fetchPublicPlans(),
      legalLastmod('terms'),
      legalLastmod('privacy'),
      legalLastmod('cookies'),
      legalLastmod('data-deletion'),
    ],
  );
  // `lastmod` real de cada página (SEO M11 y rev. 2 M2): el día en que cambió lo
  // que enseña. El texto que vive en el código lleva su fecha en
  // `lib/marketing/pages.ts` (se cambia al tocarlo, no en cada despliegue); lo
  // del panel, su fecha de guardado (solo lo que se ve: `contentUpdatedAt`);
  // los planes, la suya; las entradas, la suya. Nunca «ahora» ni la fecha del
  // despliegue: varios despliegues por semana sin cambios harían que Google
  // dejara de fiarse del `lastmod` del sitio.
  const dates = PLATFORM_PAGES_UPDATED_ON;
  const panel = website.contentUpdatedAt;
  const planDates = (plans ?? []).map((p) => p.updatedAt);
  const prices = latestDate([dates.prices, panel, ...planDates]);
  // La portada enseña además los planes y las tres últimas entradas del blog.
  const home = latestDate([
    dates.home,
    panel,
    ...planDates,
    ...blogPosts.slice(0, 3).map((p) => p.publishedAt),
  ]);
  const features = latestDate([dates.indexes, ...FEATURE_PAGES.map((p) => p.updatedOn)]);
  const solutions = latestDate([dates.indexes, ...SOLUTION_PAGES.map((p) => p.updatedOn)]);
  const blog = latestDate([dates.blog, ...blogPosts.map((p) => p.updatedAt)]);
  const declaration = latestDate(VERIFACTU_DECLARATIONS.map((d) => d.signedOn));
  const at = (lastmod: string | undefined) => (lastmod ? { lastmod } : {});
  const urls: SitemapUrl[] = [
    { loc: `${base}/`, ...at(home), changefreq: 'weekly', priority: 1 },
    { loc: `${base}/precios`, ...at(prices), changefreq: 'weekly', priority: 0.9 },
    { loc: `${base}/funcionalidades`, ...at(features), changefreq: 'monthly', priority: 0.8 },
    ...FEATURE_PAGES.map((p) => ({
      loc: `${base}${marketingPageHref(p)}`,
      ...at(latestDate([p.updatedOn])),
      changefreq: 'monthly' as const,
      priority: 0.8,
    })),
    { loc: `${base}/soluciones`, ...at(solutions), changefreq: 'monthly', priority: 0.7 },
    ...SOLUTION_PAGES.map((p) => ({
      loc: `${base}${marketingPageHref(p)}`,
      ...at(latestDate([p.updatedOn])),
      changefreq: 'monthly' as const,
      priority: 0.8,
    })),
    {
      loc: `${base}/calculadora-rentabilidad-trasteros`,
      ...at(latestDate([dates.calculator])),
      changefreq: 'monthly',
      priority: 0.7,
    },
    { loc: `${base}/blog`, ...at(blog), changefreq: 'weekly', priority: 0.7 },
    // Solo las publicadas, con su última modificación (`lastmod`).
    ...platformBlogSitemapUrls(blogPosts, base),
    // Casos de éxito: el listado y cada caso publicado (nada si no hay ninguno).
    ...successStorySitemapUrls(stories, base),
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
  return new Response(renderSitemap(website.seo.indexable ? urls : []), {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
