import {
  LANDING_SECTION_PATHS,
  renderSitemap,
  tenantPageTranslated,
  type SitemapUrl,
} from '@storageos/shared';

import { tenantSeoEntry, tenantSeoLanding } from '../shared';

/**
 * sitemap.xml del dominio propio de un tenant: su portada, precios, contacto,
 * sus locales y su blog con las direcciones de su dominio (ver `shared.ts`).
 * Solo lleva la versión inglesa (`hreflang`) de lo que está traducido (D6): el
 * blog y las páginas de zona con texto propio del negocio, sin ella.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await params;
  const entry = await tenantSeoEntry(slug);
  if (!entry?.customDomain) return new Response('Not found', { status: 404 });
  const base = `https://${entry.customDomain}`;
  const lastmod = entry.updatedAt;
  const posts =
    entry.blogPosts ?? entry.blogPostSlugs.map((slug) => ({ slug, updatedAt: entry.updatedAt }));
  const latestPost = posts.reduce(
    (max, p) => (p.updatedAt > max ? p.updatedAt : max),
    entry.updatedAt,
  );
  const withEn = (path: string) => ({
    es: `${base}${path}`,
    en: `${base}/l/en${path === '/' ? '' : path}`,
  });
  // Una zona con texto propio (en español) no tiene versión inglesa. Sin los
  // datos de la portada no se sabe: mejor sin versión inglesa que con una falsa.
  const landing = await tenantSeoLanding(slug);
  const cityTranslated = (city: string) =>
    !!landing &&
    tenantPageTranslated('area', (landing.areaPages ?? []).find((c) => c.slug === city) ?? null);
  const urls: SitemapUrl[] = [
    { loc: `${base}/`, lastmod, priority: 1, alternates: withEn('/') },
    ...LANDING_SECTION_PATHS.map((p) => ({
      loc: `${base}/${p}`,
      lastmod,
      priority: 0.8,
      alternates: withEn(`/${p}`),
    })),
    ...entry.facilitySlugs.map((f) => ({
      loc: `${base}/${encodeURIComponent(f)}`,
      lastmod,
      priority: 0.8,
      alternates: withEn(`/${encodeURIComponent(f)}`),
    })),
    ...(entry.citySlugs ?? []).map((c) => ({
      loc: `${base}/trasteros-en-${encodeURIComponent(c)}`,
      lastmod,
      priority: 0.8,
      ...(cityTranslated(c)
        ? { alternates: withEn(`/trasteros-en-${encodeURIComponent(c)}`) }
        : {}),
    })),
    ...(entry.promoSlugs ?? []).map((p) => ({
      loc: (entry.promoShortSlugs ?? []).includes(p)
        ? `${base}/${encodeURIComponent(p)}`
        : `${base}/promo/${encodeURIComponent(p)}`,
      lastmod,
      priority: 0.7,
    })),
    ...(posts.length > 0 ? [{ loc: `${base}/blog`, lastmod: latestPost, priority: 0.6 }] : []),
    ...posts.map((p) => ({
      loc: `${base}/blog/${encodeURIComponent(p.slug)}`,
      lastmod: p.updatedAt,
      priority: 0.5,
    })),
  ];
  const body = renderSitemap(urls);
  return new Response(body, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
