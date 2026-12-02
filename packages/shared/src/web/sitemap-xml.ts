/**
 * sitemap.xml con el orden que exige el esquema (sitemaps.org 0.9): `loc`,
 * `lastmod`, `changefreq`, `priority` y, al final, los enlaces de idioma
 * (`xhtml:link`, hreflang). Next.js los escribe antes de `lastmod` y el
 * documento no valida.
 */
export interface SitemapUrl {
  loc: string;
  /** ISO o `YYYY-MM-DD`. */
  lastmod?: string;
  changefreq?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
  priority?: number;
  /** Idioma → URL (se añade `x-default` con la española). */
  alternates?: Record<string, string>;
}

/**
 * La fecha más reciente de las que se conocen (ISO), o `undefined` si no hay
 * ninguna válida. Para el `lastmod` de una página que depende de varias cosas
 * (la fecha de su texto en el código, lo guardado en el panel, el catálogo…): nunca «ahora».
 */
export function latestDate(dates: readonly (string | null | undefined)[]): string | undefined {
  let best: number | null = null;
  for (const d of dates) {
    if (!d) continue;
    const t = Date.parse(d);
    if (Number.isNaN(t)) continue;
    if (best === null || t > best) best = t;
  }
  return best === null ? undefined : new Date(best).toISOString();
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Añade una entrada `<url>` propia para cada versión en otro idioma (Google pide
 * una por idioma, cada una con todos sus `hreflang`): `/l/en/precios` se lista
 * aparte, con el mismo `lastmod` y los mismos enlaces de idioma que `/precios`.
 * Las páginas sin versión traducida (sin `alternates`) no cambian.
 */
export function withLanguageUrls(urls: SitemapUrl[]): SitemapUrl[] {
  return urls.flatMap((u) => {
    const others = Object.entries(u.alternates ?? {}).filter(
      ([lang, href]) => lang !== 'es' && lang !== 'x-default' && href !== u.loc,
    );
    return [u, ...others.map(([, href]) => ({ ...u, loc: href }))];
  });
}

export function renderSitemap(urls: SitemapUrl[]): string {
  const hasAlternates = urls.some((u) => u.alternates && Object.keys(u.alternates).length > 0);
  const lines = urls.map((u) => {
    const parts = [`<loc>${escapeXml(u.loc)}</loc>`];
    if (u.lastmod) parts.push(`<lastmod>${escapeXml(u.lastmod.slice(0, 10))}</lastmod>`);
    if (u.changefreq) parts.push(`<changefreq>${u.changefreq}</changefreq>`);
    if (u.priority != null) parts.push(`<priority>${u.priority.toFixed(1)}</priority>`);
    const alts = Object.entries(u.alternates ?? {});
    if (alts.length > 0) {
      const withDefault = [...alts, ...(u.alternates?.es ? [['x-default', u.alternates.es]] : [])];
      for (const [lang, href] of withDefault) {
        parts.push(
          `<xhtml:link rel="alternate" hreflang="${escapeXml(lang!)}" href="${escapeXml(href!)}"/>`,
        );
      }
    }
    return `<url>${parts.join('')}</url>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${
      hasAlternates ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : ''
    }>`,
    ...lines,
    '</urlset>',
    '',
  ].join('\n');
}
