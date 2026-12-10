import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@storageos/database';

import { PrismaAdminService } from '../database/prisma-admin.service';

import type { Env } from '../../config/env.schema';
import type { PlatformBlogPostSearchDto, PlatformBlogSearchStatsDto } from '@storageos/shared';

/** Búsquedas que se enseñan de cada entrada. */
const QUERIES_PER_POST = 5;

interface Sums {
  clicks: number;
  impressions: number;
  weighted: number;
}

const add = (a: Sums | undefined, b: Sums): Sums => ({
  clicks: (a?.clicks ?? 0) + b.clicks,
  impressions: (a?.impressions ?? 0) + b.impressions,
  weighted: (a?.weighted ?? 0) + b.weighted,
});

const position = (s: Sums) =>
  s.impressions > 0 ? Math.round((s.weighted / s.impressions) * 10) / 10 : null;

/** `https://www.trasteros.pro/blog/x/?utm=…` → `x`; null si no es una entrada. */
function blogSlugOf(page: string): string | null {
  try {
    const path = new URL(page).pathname.replace(/\/+$/, '');
    return /^\/blog\/([^/]+)$/.exec(path)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

const bare = (host: string) => host.toLowerCase().replace(/^www\./, '');

/**
 * Cifras de Google de cada entrada del blog de trasteros.pro. Solo lee lo que
 * SEO Avanzado ya ha descargado de Search Console para el proyecto de la
 * plataforma: no llama a Google.
 */
@Injectable()
export class PlatformBlogSearchService {
  constructor(
    private readonly admin: PrismaAdminService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async stats(days: 30 | 90): Promise<PlatformBlogSearchStatsDto> {
    const empty = { days, from: null, to: null, posts: [] };
    const domains = await this.siteDomains();
    if (domains.length === 0) return { ...empty, status: 'no_project' };
    const until = domains
      .map((d) => d.dataUntil?.getTime() ?? 0)
      .reduce((a, b) => Math.max(a, b), 0);
    if (!until) return { ...empty, status: 'no_data' };
    const to = new Date(until).toISOString().slice(0, 10);
    const from = new Date(until - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const ids = domains.map((d) => d.id);

    const [pages, queries, posts, redirects] = await Promise.all([
      this.admin.$queryRaw<({ page: string } & Sums)[]>(Prisma.sql`
        SELECT page, SUM(clicks)::float8 AS clicks, SUM(impressions)::float8 AS impressions,
               SUM(position * impressions)::float8 AS weighted
        FROM seo_gsc_metrics
        WHERE domain_id = ANY(${ids}::uuid[]) AND grain = 'page'
          AND date BETWEEN ${from}::date AND ${to}::date AND strpos(page, '/blog/') > 0
        GROUP BY page`),
      this.admin.$queryRaw<({ page: string; query: string } & Sums)[]>(Prisma.sql`
        SELECT page, query, SUM(clicks)::float8 AS clicks,
               SUM(impressions)::float8 AS impressions,
               SUM(position * impressions)::float8 AS weighted
        FROM seo_gsc_metrics
        WHERE domain_id = ANY(${ids}::uuid[]) AND grain = 'query_page'
          AND date BETWEEN ${from}::date AND ${to}::date AND strpos(page, '/blog/') > 0
        GROUP BY page, query
        ORDER BY SUM(clicks) DESC, SUM(impressions) DESC
        LIMIT 5000`),
      this.admin.platformBlogPost.findMany({ select: { id: true, slug: true } }),
      this.admin.platformBlogSlugRedirect.findMany({ select: { oldSlug: true, targetId: true } }),
    ]);

    // Lo que Google aún enseña con una dirección antigua es de la misma entrada.
    const postOf = new Map<string, string>(redirects.map((r) => [r.oldSlug, r.targetId]));
    for (const p of posts) postOf.set(p.slug, p.id);

    const totals = new Map<string, Sums>();
    for (const row of pages) {
      const slug = blogSlugOf(row.page);
      const id = slug ? postOf.get(slug) : undefined;
      if (id) totals.set(id, add(totals.get(id), row));
    }
    const words = new Map<string, Map<string, Sums>>();
    for (const row of queries) {
      const slug = blogSlugOf(row.page);
      const id = slug ? postOf.get(slug) : undefined;
      if (!id || !row.query) continue;
      const byQuery = words.get(id) ?? new Map<string, Sums>();
      byQuery.set(row.query, add(byQuery.get(row.query), row));
      words.set(id, byQuery);
    }

    const out: PlatformBlogPostSearchDto[] = [...totals].map(([postId, sums]) => ({
      postId,
      clicks: sums.clicks,
      impressions: sums.impressions,
      position: position(sums),
      queries: [...(words.get(postId) ?? [])]
        .sort(([, a], [, b]) => b.clicks - a.clicks || b.impressions - a.impressions)
        .slice(0, QUERIES_PER_POST)
        .map(([query, s]) => ({
          query,
          clicks: s.clicks,
          impressions: s.impressions,
          position: position(s),
        })),
    }));
    return { days, status: 'ok', from, to, posts: out };
  }

  /**
   * Los dominios de trasteros.pro en los proyectos de la plataforma: por su
   * nombre o, si el proyecto está marcado como el que cuenta la web, el principal.
   */
  private async siteDomains(): Promise<{ id: string; dataUntil: Date | null }[]> {
    let host = '';
    try {
      host = bare(new URL(this.config.get('WEB_BASE_URL', { infer: true })).hostname);
    } catch {
      host = '';
    }
    const projects = await this.admin.seoProject.findMany({
      where: { tenantId: null },
      select: {
        platformConversions: true,
        domains: { select: { id: true, domain: true, role: true, dataUntil: true } },
      },
    });
    const byName = projects
      .flatMap((p) => p.domains)
      .filter((d) => host.includes('.') && bare(d.domain) === host);
    if (byName.length > 0) return byName;
    return projects
      .filter((p) => p.platformConversions === true)
      .flatMap((p) => p.domains.filter((d) => d.role === 'primary'));
  }
}
